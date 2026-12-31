import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentDto } from "@shared/dto/collaboration.js";
import type { StageRunDto } from "@shared/dto/workflow.js";
import {
  chatDeliveryKey,
  parseStageChatMessageRunId,
  stageChatCommentMessageId,
  stageChatMessageId,
  stageChatSubmissionRef,
} from "@shared/dto/stage-chat.js";
import { presentComment, presentStageRun } from "../server/api/present.js";
import { readRedactor } from "../server/read-redact.js";
import { inspectAgentMessageDelivery } from "../server/paseo/message-delivery.js";
import { readParkedTurnHumanMessages } from "../server/paseo/parked-turn-proof.js";
import { normalizeAgent } from "../server/paseo/normalize.js";
import type { PaseoClient } from "@getpaseo/client";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: Array<{ root: string; close: () => Promise<void> }> = [];
const owner = { kind: "human" as const, name: "Owner" };
const UUID_1 = "550e8400-e29b-41d4-a716-446655440001";
const UUID_2 = "550e8400-e29b-41d4-a716-446655440002";

afterEach(async () => {
  vi.restoreAllMocks();
  while (desks.length) {
    const item = desks.pop()!;
    await item.close();
    await cleanup(item.root);
  }
});

async function setup(options: { supportsQueue?: boolean; reuseStageAgent?: boolean } = {}) {
  const desk = await boot();
  desks.push(desk);
  const { store, engine, session, bridge } = desk;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  const request = async (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, authed(auth, {
    method,
    body: data === undefined ? undefined : JSON.stringify(data),
  }));
  session.holdWaits = true;
  (session as unknown as { supportsNonAgentMessageQueue: () => boolean }).supportsNonAgentMessageQueue =
    () => options.supportsQueue !== false;
  await bridge.watch(connectionId);
  await bridge.drain();

  const { project } = await (await request("POST", "/api/projects", {
    name: "ChatProj",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json();
  const { template } = await (await request("POST", "/api/templates", {
    name: "Chat Flow",
    catalogConnectionId: connectionId,
    reuseStageAgent: options.reuseStageAgent ?? false,
    stages: [
      { name: "Build", kind: "agent", provider: "codex/gpt-5", autoAdvance: true },
      { name: "Verify", kind: "agent", provider: "codex/gpt-5", autoAdvance: true },
    ],
  })).json();
  const { task } = await (await request("POST", "/api/tasks", {
    projectId: project.id,
    title: "Chat Task",
    templateId: template.id,
  })).json();
  const taskId = task.id as string;
  bindTaskSnapshot(store, taskId, template.id);
  await engine.startWorkflow(taskId, owner);
  await bridge.drain();

  const detail = () => request("GET", `/api/tasks/${taskId}`).then((r) => r.json()) as Promise<{
    runs: StageRunDto[];
    comments: CommentDto[];
    stages: Array<{ id: string; name: string }>;
  }>;
  const run = () => store.runs.getStageRun(store.tasks.getTask(taskId)!.current_run_id!)!;
  const postDirect = (runId: string, text: string, clientMessageId = UUID_1) =>
    request("POST", `/api/tasks/${taskId}/runs/${runId}/messages`, { text, clientMessageId });
  const getStatus = (runId: string, messageId: string, query: { connectionId: string; endpointGeneration: number; agentId: string }) => {
    const qs = new URLSearchParams({
      connectionId: query.connectionId,
      endpointGeneration: String(query.endpointGeneration),
      agentId: query.agentId,
    });
    return request("GET", `/api/tasks/${taskId}/runs/${runId}/messages/${encodeURIComponent(messageId)}/status?${qs.toString()}`);
  };
  const postComment = (body: Record<string, unknown>) => request("POST", `/api/tasks/${taskId}/comments`, body);
  const stages = store.workflow.listTaskStages(taskId);
  return { desk, request, session, connectionId, taskId, stages, detail, run, postDirect, getStatus, postComment };
}

describe("stage chat send slice", () => {
  it("exports stage-chat DTO helpers and parses run ownership strictly", () => {
    expect(stageChatMessageId("run_a", UUID_1)).toBe(`folio-chat:run_a:${UUID_1}`);
    expect(stageChatCommentMessageId("run_a", "cmt_1")).toBe("folio-chat:run_a:comment:cmt_1");
    expect(parseStageChatMessageRunId(`folio-chat:run_a:${UUID_1}`)).toBe("run_a");
    expect(parseStageChatMessageRunId("folio-chat:run_a:comment:cmt_1")).toBe("run_a");
    expect(parseStageChatMessageRunId("comment:cmt_1")).toBeNull();
    expect(parseStageChatMessageRunId("reuse:run_a:nonce")).toBeNull();
    expect(chatDeliveryKey({ connectionId: "c1", endpointGeneration: 2, agentId: "a1", messageId: "m1" }))
      .not.toBe(chatDeliveryKey({ connectionId: "c2", endpointGeneration: 2, agentId: "a1", messageId: "m1" }));
  });

  it("V6: sends direct chat strictly with queue behavior and rejects unsupported hosts without downgrading", async () => {
    const ok = await setup({ supportsQueue: true });
    const r = ok.run();
    const res = await ok.postDirect(r.id, "hello queue", UUID_1);
    expect(res.status).toBe(200);
    const json = await res.json() as Record<string, unknown>;
    expect(json).toEqual({
      status: "accepted_queued",
      connectionId: r.connection_id,
      endpointGeneration: r.paseo_endpoint_generation ?? 0,
      agentId: r.paseo_agent_id,
      messageId: stageChatMessageId(r.id, UUID_1),
    });
    expect("deliveryStatus" in json).toBe(false);
    expect(ok.session.sends.at(-1)).toMatchObject({
      messageId: stageChatMessageId(r.id, UUID_1),
      behavior: "queue",
    });

    const unsupported = await setup({ supportsQueue: false });
    const ur = unsupported.run();
    const uRes = await unsupported.postDirect(ur.id, "blocked", UUID_1);
    expect(uRes.status).toBe(409);
    expect(((await uRes.json()).error as { code: string }).code).toBe("stage_chat.queue_unsupported");
    expect(unsupported.session.sends).toEqual([]);

    // Dual-write comment must also fail closed inside tx with zero orphan comment.
    const cRes = await unsupported.postComment({
      body: "no orphan",
      submissionId: "sub_queue_unsup",
      stageChat: { expectedRunId: ur.id, mode: "work_turn" },
    });
    expect(cRes.status).toBe(409);
    expect(unsupported.desk.store.collaboration.listComments(unsupported.taskId)).toHaveLength(0);
  });

  it("V5: aborts direct send and dual-write work_turn when the run changes during inspectLive", async () => {
    const f = await setup();
    const first = f.run();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const origRefresh = f.session.refreshAgent.bind(f.session);
    let blockFirst = true;
    vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
      if (blockFirst && id === first.paseo_agent_id) {
        blockFirst = false;
        entered.resolve();
        await release.promise;
      }
      return origRefresh(id);
    });

    const directPromise = f.postDirect(first.id, "stale target", UUID_1);
    await entered.promise;
    await f.desk.engine.deliverStage(f.taskId, first.id, owner, { summary: "Stage 1 done" });
    release.resolve();
    await f.desk.bridge.drain();

    const directRes = await directPromise;
    expect(directRes.status).toBe(409);
    expect(((await directRes.json()).error as { code: string }).code).toBe("stage_chat.run_changed");
    expect(f.session.sends).toEqual([]);

    // Now test comment dual-write changing during inspectLive -> skipped("target_changed"), never redirected.
    const second = f.run();
    const entered2 = Promise.withResolvers<void>();
    const release2 = Promise.withResolvers<void>();
    let blockSecond = true;
    vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
      if (blockSecond && id === second.paseo_agent_id) {
        blockSecond = false;
        entered2.resolve();
        await release2.promise;
      }
      return origRefresh(id);
    });
    const commentRes = await f.postComment({
      body: "dual-write stale",
      submissionId: "sub_stale_comment",
      stageChat: { expectedRunId: second.id, mode: "work_turn" },
    });
    expect(commentRes.status).toBe(201);
    const commentId = ((await commentRes.json()).comment as CommentDto).id;
    await entered2.promise;
    await f.desk.engine.rejectStage(f.taskId, second.task_stage_id, owner, { reason: "rerun", expectedRunId: second.id });
    release2.resolve();
    await f.desk.bridge.drain();

    const saved = (await f.detail()).comments.find((c) => c.id === commentId)!;
    expect(saved.notifications?.[0]).toMatchObject({ status: "skipped", reason: "target_changed" });
    expect(f.session.sends).toEqual([]);
  });

  it("V6-perm: refuses direct send when pending permissions exist and never approves them", async () => {
    const f = await setup();
    const r = f.run();
    const agent = f.session.agents.find((a) => a.id === r.paseo_agent_id)!;
    agent.pendingPermissions = [{ id: "perm_1", name: "shell", kind: "tool", title: "Run shell", description: null }];
    const res = await f.postDirect(r.id, "do not bypass perm", UUID_1);
    expect(res.status).toBe(409);
    expect(((await res.json()).error as { code: string }).code).toBe("stage_chat.permission_pending");
    expect(f.session.sends).toEqual([]);
    expect(agent.pendingPermissions).toHaveLength(1);
  });

  it("V7: distinguishes work_turn (no comment_turn_dispatches), plain @, replay conflicts, and mixed batch", async () => {
    const f = await setup();
    const r = f.run();
    f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
    await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));

    // Plain @ writes comment_turn_dispatches.
    const plainRes = await f.postComment({
      body: "plain mention",
      notifyStageIds: [r.task_stage_id],
      submissionId: "sub_plain_1",
    });
    expect(plainRes.status).toBe(201);
    await f.desk.bridge.drain();
    const plainMsgId = f.session.sends.at(-1)!.messageId;
    expect(f.desk.store.collaboration.hasCommentTurnDispatch(f.run(), plainMsgId)).toBe(true);

    // work_turn requires submissionId.
    const missingSub = await f.postComment({
      body: "missing sub",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    });
    expect(missingSub.status).toBe(400);

    // work_turn does NOT write comment_turn_dispatches and uses folio-chat:<runId>:comment:<commentId>.
    const wtRes = await f.postComment({
      body: "please proceed",
      submissionId: "sub_wt_1",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    });
    expect(wtRes.status).toBe(201);
    const wtComment = (await wtRes.json()).comment as CommentDto;
    await f.desk.bridge.drain();
    const wtMsgId = stageChatCommentMessageId(r.id, wtComment.id);
    expect(f.session.sends.at(-1)).toMatchObject({ messageId: wtMsgId, behavior: "queue" });
    expect(f.desk.store.collaboration.hasCommentTurnDispatch(f.run(), wtMsgId)).toBe(false);

    // Identical replay returns 200 without resending; conflicting payload returns 409.
    const sendCount = f.session.sends.length;
    const replayOk = await f.postComment({
      body: "please proceed",
      submissionId: "sub_wt_1",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    });
    expect(replayOk.status).toBe(200);
    expect(f.session.sends).toHaveLength(sendCount);

    const replayConflict = await f.postComment({
      body: "changed body",
      submissionId: "sub_wt_1",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    });
    expect(replayConflict.status).toBe(409);
    expect((await f.postComment({
      body: "please proceed", summary: "changed metadata", submissionId: "sub_wt_1",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    })).status).toBe(409);
    expect((await f.postComment({ body: "please proceed", submissionId: "sub_wt_1" })).status).toBe(409);
    expect(f.session.sends).toHaveLength(sendCount);

    // Pure @ control stays parked.
    const agent = f.session.agents.find((a) => a.id === r.paseo_agent_id)!;
    const t0 = new Date(Date.now() + 1000).toISOString();
    f.session.submittedPrompts.push({ agentId: r.paseo_agent_id!, clientMessageId: plainMsgId, turnId: "pure_at_turn" });
    agent.status = "running";
    agent.activeTurn = { turnId: "pure_at_turn", startedAt: t0 };
    agent.updatedAt = t0;
    f.session.emitAgents();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(f.run().status).toBe("awaiting_delivery");

    // Mixed batch: plain @ opener + work_turn in the SAME turn MUST wake awaiting_delivery -> running.
    const t1 = new Date(Date.now() + 2000).toISOString();
    f.session.submittedPrompts.push(
      { agentId: r.paseo_agent_id!, clientMessageId: plainMsgId, turnId: "mixed_turn_1" },
      { agentId: r.paseo_agent_id!, clientMessageId: wtMsgId, turnId: "mixed_turn_1" },
    );
    agent.status = "running";
    agent.activeTurn = { turnId: "mixed_turn_1", startedAt: t1 };
    agent.updatedAt = t1;
    f.session.emitAgents();
    await vi.waitFor(() => expect(f.run().status).toBe("running"));
  });

  it("V8: treats post-send errors as unknown, validates exact query binding, and reports queue vs timeline source", async () => {
    const f = await setup();
    const r = f.run();
    const msgId = stageChatMessageId(r.id, UUID_1);
    const binding = {
      connectionId: r.connection_id!,
      endpointGeneration: r.paseo_endpoint_generation ?? 0,
      agentId: r.paseo_agent_id!,
    };

    // Missing or duplicate status query params -> 400.
    expect((await f.request("GET", `/api/tasks/${f.taskId}/runs/${r.id}/messages/${encodeURIComponent(msgId)}/status?connectionId=${binding.connectionId}`)).status).toBe(400);
    expect((await f.request("GET", `/api/tasks/${f.taskId}/runs/${r.id}/messages/${encodeURIComponent(msgId)}/status?connectionId=a&connectionId=b&endpointGeneration=0&agentId=${binding.agentId}`)).status).toBe(400);

    vi.spyOn(f.session, "send").mockRejectedValueOnce(Object.assign(new Error("flush failed after enqueue"), { name: "DaemonRpcError", code: "not_live" }));
    const sendRes = await f.postDirect(r.id, "maybe accepted", UUID_1);
    expect(sendRes.status).toBe(202);
    expect(await sendRes.json()).toEqual({ status: "unknown", reason: "unconfirmed", ...binding, messageId: msgId });

    // Queue hit -> confirmed_queued with source: "queue".
    f.session.queuedMessages.set(binding.agentId, [{ id: msgId, text: "maybe accepted" }]);
    const qRes = await f.getStatus(r.id, msgId, binding);
    expect(qRes.status).toBe(200);
    expect(await qRes.json()).toEqual({ status: "confirmed_queued", source: "queue", ...binding, messageId: msgId });

    // Dequeued into timeline -> confirmed_timeline with source: "timeline".
    f.session.queuedMessages.delete(binding.agentId);
    f.session.timelineMessageIds.set(binding.agentId, [{ clientMessageId: msgId, text: "maybe accepted" }]);
    const tRes = await f.getStatus(r.id, msgId, binding);
    expect(tRes.status).toBe(200);
    expect(await tRes.json()).toEqual({ status: "confirmed_timeline", source: "timeline", ...binding, messageId: msgId });

    // Mismatched immutable binding -> target_changed without querying host.
    const inspectSpy = vi.spyOn(f.session, "inspectMessageDelivery");
    const badBinding = await f.getStatus(r.id, msgId, { ...binding, agentId: "agt_other" });
    expect(badBinding.status).toBe(200);
    expect(await badBinding.json()).toMatchObject({ status: "target_changed", agentId: "agt_other", messageId: msgId });
    expect(inspectSpy).not.toHaveBeenCalled();

    // Old run remains read-only checkable after moving to next stage.
    await f.desk.engine.deliverStage(f.taskId, r.id, owner, { summary: "done" });
    await f.desk.bridge.drain();
    const oldRunRes = await f.getStatus(r.id, msgId, binding);
    expect(oldRunRes.status).toBe(200);
    expect(await oldRunRes.json()).toEqual({ status: "confirmed_timeline", source: "timeline", ...binding, messageId: msgId });

    // Endpoint generation bump during in-flight status read -> endpoint_changed.
    f.session.deliveryInspectOverride = async () => {
      f.desk.store.connections.updateConnection(binding.connectionId, {
        endpoint_generation: binding.endpointGeneration + 1,
        updated_at: new Date().toISOString(),
      });
      return { status: "confirmed", matchedLegacy: false, source: "timeline" };
    };
    const retargeted = await f.getStatus(r.id, msgId, binding);
    expect(retargeted.status).toBe(200);
    expect(await retargeted.json()).toEqual({ status: "endpoint_changed", ...binding, messageId: msgId });
  });

  it("reconciles an unanswered checked POST by its original submission without resending", async () => {
    const f = await setup();
    const r = f.run();
    const binding = { connectionId: r.connection_id!, endpointGeneration: r.paseo_endpoint_generation ?? 0, agentId: r.paseo_agent_id! };
    const submissionId = "82fe92fff00542c3b6089df6dcebaad0";
    const reference = stageChatSubmissionRef(r.id, submissionId);
    expect(await (await f.getStatus(r.id, reference, binding)).json()).toEqual({ ...binding, messageId: reference, status: "unknown" });
    const response = await f.postComment({ body: "record this", submissionId, stageChat: { mode: "work_turn", expectedRunId: r.id } });
    expect(response.status).toBe(201);
    const { comment } = await response.json() as { comment: CommentDto };
    await f.desk.bridge.drain();
    const messageId = stageChatCommentMessageId(r.id, comment.id);
    f.session.timelineMessageIds.set(binding.agentId, [{ clientMessageId: messageId, text: "record this" }]);
    expect(await (await f.getStatus(r.id, reference, binding)).json())
      .toEqual({ ...binding, messageId, status: "confirmed_timeline", source: "timeline" });
    expect(f.session.sends.filter((send) => send.messageId === messageId)).toHaveLength(1);
    expect((await f.detail()).comments).toHaveLength(1);
  });

  it("V9: projects delivery and paseoEndpointGeneration to human detail only, shares group delivery, and preserves delivery across restart", async () => {
    const f = await setup();
    const r = f.run();
    const cRes = await f.postComment({
      body: "persist delivery",
      submissionId: "sub_persist",
      stageChat: { expectedRunId: r.id, mode: "work_turn" },
    });
    expect(cRes.status).toBe(201);
    const created = (await cRes.json()).comment as CommentDto;
    await f.desk.bridge.drain();

    const detail = await f.detail();
    const humanRun = detail.runs.find((item) => item.id === r.id)!;
    const humanComment = detail.comments.find((item) => item.id === created.id)!;
    expect(humanRun.paseoEndpointGeneration).toBe(r.paseo_endpoint_generation ?? 0);
    expect(humanComment.notifications?.[0]?.delivery).toEqual({
      connectionId: r.connection_id,
      endpointGeneration: r.paseo_endpoint_generation ?? 0,
      agentId: r.paseo_agent_id,
      messageId: stageChatCommentMessageId(r.id, created.id),
    });

    // Default presenters (used by agent/MCP/history) MUST omit both fields.
    const rawComment = f.desk.store.collaboration.getComment(created.id)!;
    const redactor = readRedactor(f.desk.store);
    expect("paseoEndpointGeneration" in presentStageRun(r, redactor)).toBe(false);
    expect(presentComment(rawComment, redactor).notifications?.[0]?.delivery).toBeUndefined();

    // Simulate crash during sending and verify settleInterruptedCommentNotifications keeps delivery.
    const delivery = humanComment.notifications![0]!.delivery!;
    f.desk.store.collaboration.setCommentNotifications(created.id, [{
      stageId: r.task_stage_id,
      stageName: "Build",
      stagePosition: 0,
      delivery,
      status: "pending",
      phase: "sending",
    }]);
    f.desk.store.collaboration.settleInterruptedCommentNotifications();
    const settled = presentComment(f.desk.store.collaboration.getComment(created.id)!, redactor, { includeChatDelivery: true });
    expect(settled.notifications?.[0]).toMatchObject({ status: "unknown", reason: "unconfirmed", delivery });

    // Legacy receipt without delivery stays intact without guessing.
    const legacyRes = await f.postComment({ body: "legacy" });
    const legacyId = ((await legacyRes.json()).comment as CommentDto).id;
    f.desk.store.collaboration.setCommentNotifications(legacyId, [{
      stageId: r.task_stage_id,
      stageName: "Build",
      stagePosition: 0,
      status: "sent",
    }]);
    const legacyDto = (await f.detail()).comments.find((c) => c.id === legacyId)!;
    expect(legacyDto.notifications?.[0]?.delivery).toBeUndefined();
  });

  it("late dequeue: foreign folio-chat:<runA>:* does NOT wake reused run B (even mixed with B's @ opener)", async () => {
    const f = await setup({ reuseStageAgent: true });
    const runA = f.run();
    const lateDirectId = stageChatMessageId(runA.id, UUID_2);
    const lateCommentId = stageChatCommentMessageId(runA.id, "cmt_from_a");
    const firstAgent = f.session.agents.find((a) => a.id === runA.paseo_agent_id)!;
    firstAgent.status = "idle";
    firstAgent.activeTurn = null;
    firstAgent.updatedAt = new Date(Date.now() + 1000).toISOString();
    f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
    await f.desk.engine.rejectStage(f.taskId, runA.task_stage_id, owner, { reason: "Rework stage A", expectedRunId: runA.id });
    await f.desk.bridge.drain();
    const runB = f.run();
    expect(runB.id).not.toBe(runA.id);
    expect(runB.paseo_agent_id).toBe(runA.paseo_agent_id);

    // First finish runB's own admitted reuse turn (proving B's opening anchor), then park in awaiting_delivery.
    const reuseAgent = f.session.agents.find((a) => a.id === runB.paseo_agent_id)!;
    const reuseMsgId = `reuse:${runB.id}:${runB.spawn_nonce}`;
    const reuseAt = new Date(Date.now() + 2000).toISOString();
    f.session.submittedPrompts.push({ agentId: runB.paseo_agent_id!, clientMessageId: reuseMsgId, turnId: "reuse_turn_b" });
    reuseAgent.status = "idle";
    reuseAgent.activeTurn = null;
    reuseAgent.updatedAt = reuseAt;
    f.session.releaseWait({ status: "idle", error: null, lastMessage: "B parked", turnId: "reuse_turn_b" });
    await vi.waitFor(() => expect(f.run().status).toBe("awaiting_delivery"));

    const agent = f.session.agents.find((a) => a.id === runB.paseo_agent_id)!;
    const t0 = new Date(Date.now() + 3000).toISOString();
    f.session.submittedPrompts.push({ agentId: runB.paseo_agent_id!, clientMessageId: lateDirectId, turnId: "late_from_a_direct" });
    agent.status = "running";
    agent.activeTurn = { turnId: "late_from_a_direct", startedAt: t0 };
    agent.updatedAt = t0;
    f.session.emitAgents();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(f.run().status).toBe("awaiting_delivery");

    // Same when B has a plain @ opener mixed with A's late comment work_turn.
    const plainRes = await f.postComment({ body: "mention B", notifyStageIds: [runB.task_stage_id], submissionId: "sub_b_at" });
    expect(plainRes.status).toBe(201);
    await f.desk.bridge.drain();
    const bMentionId = f.session.sends.at(-1)!.messageId;
    const t1 = new Date(Date.now() + 4000).toISOString();
    f.session.submittedPrompts.push(
      { agentId: runB.paseo_agent_id!, clientMessageId: bMentionId, turnId: "late_from_a_mixed" },
      { agentId: runB.paseo_agent_id!, clientMessageId: lateCommentId, turnId: "late_from_a_mixed" },
    );
    agent.status = "running";
    agent.activeTurn = { turnId: "late_from_a_mixed", startedAt: t1 };
    agent.updatedAt = t1;
    f.session.emitAgents();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(f.run().status).toBe("awaiting_delivery");
  });

  it("readParkedTurnHumanMessages walks whole turn pages and returns null on cut-off boundaries", async () => {
    const timestamp = "2026-12-31T00:00:00.000Z";
    const rawAgent = { id: "agt_p", status: "running", activeTurn: { turnId: "t_mix", startedAt: timestamp }, updatedAt: timestamp, pendingPermissions: [] };
    const snap = normalizeAgent(rawAgent as Parameters<typeof normalizeAgent>[0]);
    const userEntry = (seq: number, turnId: string, clientMessageId: string) => ({
      turnId,
      seqStart: seq,
      seqEnd: seq,
      item: { type: "user_message", text: "msg", clientMessageId },
    });
    const fakeClient = (pages: Array<Record<string, unknown>>) => ({
      agents: { ref: () => ({ timeline: { refetch: vi.fn(async () => pages.shift()) } }) },
    }) as unknown as PaseoClient;

    // 2-page mixed turn: tail has work_turn, older page has @ opener.
    const ok = await readParkedTurnHumanMessages(fakeClient([
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: false, hasOlder: true, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 2 }, entries: [userEntry(2, "t_mix", "folio-chat:run_1:comment:cmt_2")] },
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: true, hasOlder: false, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 1 }, entries: [userEntry(1, "t_mix", "comment:cmt_1:stg_1")] },
    ]), "agt_p", snap);
    expect(ok).toEqual({
      turnId: "t_mix",
      openerMessageId: "comment:cmt_1:stg_1",
      humanMessageIds: ["comment:cmt_1:stg_1", "folio-chat:run_1:comment:cmt_2"],
    });

    // Cut-off boundary after 4 pages -> null (retry, never guess).
    const cut = await readParkedTurnHumanMessages(fakeClient([
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: false, hasOlder: true, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 5 }, entries: [userEntry(5, "t_mix", "folio-chat:run_1:x")] },
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: true, hasOlder: true, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 4 }, entries: [userEntry(4, "t_mix", "m4")] },
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: true, hasOlder: true, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 3 }, entries: [userEntry(3, "t_mix", "m3")] },
      { agentId: "agt_p", agent: rawAgent, epoch: "e1", hasNewer: true, hasOlder: true, gap: false, staleCursor: false, startCursor: { epoch: "e1", seq: 2 }, entries: [userEntry(2, "t_mix", "m2")] },
    ]), "agt_p", snap);
    expect(cut).toBeNull();
  });

  it("inspectAgentMessageDelivery returns source queue vs timeline without fabricating conflict", async () => {
    const rawAgent = { id: "agt_d", archivedAt: null };
    const queueClient = {
      agents: {
        ref: () => ({
          queue: { list: async () => ({ items: [{ id: "folio-chat:r1:u1", text: "hi" }] }) },
          timeline: { refetch: async () => { throw new Error("should not walk timeline on queue hit"); } },
        }),
      },
    } as unknown as PaseoClient;
    expect(await inspectAgentMessageDelivery(queueClient, "agt_d", { messageId: "folio-chat:r1:u1" })).toMatchObject({
      status: "confirmed",
      matchedLegacy: false,
      source: "queue",
    });

    const timelineClient = {
      agents: {
        ref: () => ({
          queue: { list: async () => ({ items: [] }) },
          timeline: {
            refetch: async () => ({
              agentId: "agt_d",
              agent: rawAgent,
              epoch: "ep1",
              hasNewer: false,
              hasOlder: false,
              gap: false,
              staleCursor: false,
              startCursor: { epoch: "ep1", seq: 1 },
              endCursor: { epoch: "ep1", seq: 1 },
              entries: [{ seqStart: 1, seqEnd: 1, item: { type: "user_message", clientMessageId: "folio-chat:r1:u1", text: "different text" } }],
            }),
          },
        }),
      },
    } as unknown as PaseoClient;
    expect(await inspectAgentMessageDelivery(timelineClient, "agt_d", { messageId: "folio-chat:r1:u1" })).toMatchObject({
      status: "confirmed",
      matchedLegacy: false,
      source: "timeline",
    });
  });
});
