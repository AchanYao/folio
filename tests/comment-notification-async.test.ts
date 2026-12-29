import { afterEach, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { presentComment } from "../server/api/present.js";
import { readRedactor } from "../server/read-redact.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: (OpenedFolio & { root: string })[] = [];
const owner = { kind: "human", name: "Owner" } as const;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup({ archive = false }: { archive?: boolean } = {}) {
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
  const { project } = await (await request("POST", "/api/projects", {
    name: "AsyncNotify", defaultConnectionId: connectionId, defaultCwd: "/repo",
  })).json();
  const { template } = await (await request("POST", "/api/templates", {
    name: "AsyncNotify", catalogConnectionId: connectionId, archiveAgentOnStageDeliver: archive,
    stages: [
      { kind: "agent", name: "Plan", provider: "codex/gpt", autoAdvance: true },
      { kind: "agent", name: "Build", provider: "codex/gpt", autoAdvance: true },
      { kind: "agent", name: "Verify", provider: "codex/gpt" },
    ],
  })).json();
  const { task } = await (await request("POST", "/api/tasks", {
    projectId: project.id, title: "Async comment notify", templateId: template.id,
  })).json();
  const id = task.id as string;
  bindTaskSnapshot(store, id, template.id);
  await engine.startWorkflow(id, owner);
  const detail = `/api/tasks/${id}`;
  const commentPath = `${detail}/comments`;
  return {
    ...desk,
    id,
    request,
    connectionId,
    detail,
    commentPath,
    stages: store.workflow.listTaskStages(id),
    run: () => store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!,
    comments: async (): Promise<CommentDto[]> => (await (await request("GET", detail)).json()).comments,
  };
}

it("returns 201 immediately while inspectLive and send are blocked, mixing local skips and pending remote targets", async () => {
  const f = await setup();
  const firstRun = f.run();
  await f.engine.deliverStage(f.id, firstRun.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const secondRun = f.run();

  // First stage: online remote (blocked on inspectLive).
  // Second stage: online remote (also blocked on send after inspectLive).
  // Third stage: no bound agent -> synchronous local skip.
  const inspectEntered = Promise.withResolvers<void>();
  const releaseInspect = Promise.withResolvers<void>();
  const sendEntered = Promise.withResolvers<void>();
  const releaseSend = Promise.withResolvers<void>();
  const origInspect = f.session.refreshAgent.bind(f.session);
  const origSend = f.session.send.bind(f.session);

  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === firstRun.paseo_agent_id) {
      inspectEntered.resolve();
      await releaseInspect.promise;
    }
    return origInspect(id);
  });
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    if (id === secondRun.paseo_agent_id) {
      sendEntered.resolve();
      await releaseSend.promise;
    }
    await origSend(id, text, options);
  });

  const targetIds = [f.stages[0]!.id, f.stages[1]!.id, f.stages[2]!.id];
  const response = await f.request("POST", f.commentPath, {
    body: "Mixed targets", notifyStageIds: targetIds, submissionId: "mixed-async-1",
  });
  expect(response.status).toBe(201);
  const created = (await response.json()).comment as CommentDto;
  expect(created.notifications).toMatchObject([
    { stageId: f.stages[0]!.id, status: "pending", phase: "checking" },
    { stageId: f.stages[1]!.id, status: "pending", phase: "checking" },
    { stageId: f.stages[2]!.id, status: "skipped", reason: "no_agent" },
  ]);

  try {
    await inspectEntered.promise;
    await sendEntered.promise;
    const replay = await f.request("POST", f.commentPath, {
      body: "Mixed targets", notifyStageIds: targetIds, submissionId: "mixed-async-1",
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()).comment.notifications).toMatchObject([
      { stageId: f.stages[0]!.id, status: "pending", phase: "checking" },
      { stageId: f.stages[1]!.id, status: "pending", phase: "sending" },
      { stageId: f.stages[2]!.id, status: "skipped", reason: "no_agent" },
    ]);
  } finally {
    releaseInspect.resolve();
    releaseSend.resolve();
  }

  await f.bridge.drain();
  const settled = (await f.comments()).find((item) => item.id === created.id)!;
  expect(settled.notifications).toMatchObject([
    { stageId: f.stages[0]!.id, status: "sent" },
    { stageId: f.stages[1]!.id, status: "sent" },
    { stageId: f.stages[2]!.id, status: "skipped", reason: "no_agent" },
  ]);
  expect(f.session.sends).toHaveLength(2);
});

it("synchronously skips archiving when a shared current run has a pending archive", async () => {
  const f = await setup({ archive: true });
  const firstRun = f.run();
  const archiveGate = Promise.withResolvers<void>();
  const archiveStarted = Promise.withResolvers<void>();
  f.session.archiveAgentHook = () => {
    archiveStarted.resolve();
    return archiveGate.promise;
  };
  // Point stage 2 (unstarted) at a distinct run ID sharing the exact same agent and endpoint as the archiving current run.
  const otherStage = f.stages[2]!;
  f.store.runs.insertStageRun({
    ...firstRun,
    id: "run_shared_peer",
    task_stage_id: otherStage.id,
    status: "delivered",
    paseo_agent_id: firstRun.paseo_agent_id,
  });
  const refreshSpy = vi.spyOn(f.session, "refreshAgent");
  try {
    await f.engine.deliverStage(f.id, firstRun.id, owner, { summary: "Done" });
    await archiveStarted.promise;
    // Wait until current_run_id points elsewhere, then point it back to the archiving run so peer check hits guardedRun.
    f.store.db.prepare("UPDATE tasks SET current_run_id = ? WHERE id = ?").run(firstRun.id, f.id);
    const res = await f.request("POST", f.commentPath, { body: "Check archiving", notifyStageIds: [otherStage.id] });
    expect(res.status).toBe(201);
    const created = (await res.json()).comment as CommentDto;
    expect(created.notifications).toMatchObject([{ stageId: otherStage.id, status: "skipped", reason: "archiving" }]);
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(f.session.sends).toEqual([]);
  } finally {
    archiveGate.resolve();
  }
  await f.bridge.drain();
});

it("guards shutdown during in-flight checking and sending and settles precisely on restart without resending", async () => {
  const f = await setup();
  const firstRun = f.run();
  await f.engine.deliverStage(f.id, firstRun.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const secondRun = f.run();

  const checkingEntered = Promise.withResolvers<void>();
  const releaseChecking = Promise.withResolvers<void>();
  const sendingEntered = Promise.withResolvers<void>();
  const releaseSending = Promise.withResolvers<void>();
  const origInspect = f.session.refreshAgent.bind(f.session);

  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    if (id === firstRun.paseo_agent_id) {
      checkingEntered.resolve();
      await releaseChecking.promise;
      throw Object.assign(new Error("Host closed"), { code: "DAEMON_REQUEST_TIMEOUT" });
    }
    return origInspect(id);
  });
  vi.spyOn(f.session, "send").mockImplementation(async (id) => {
    if (id === secondRun.paseo_agent_id) {
      sendingEntered.resolve();
      await releaseSending.promise;
      throw Object.assign(new Error("Disconnected during shutdown"), { code: "DAEMON_REQUEST_TIMEOUT" });
    }
  });

  const checkRes = await f.request("POST", f.commentPath, { body: "In-flight check", notifyStageIds: [f.stages[0]!.id] });
  const sendRes = await f.request("POST", f.commentPath, { body: "In-flight send", notifyStageIds: [f.stages[1]!.id] });
  expect(checkRes.status).toBe(201);
  expect(sendRes.status).toBe(201);
  const checkId = ((await checkRes.json()).comment as CommentDto).id;
  const sendId = ((await sendRes.json()).comment as CommentDto).id;

  await checkingEntered.promise;
  await sendingEntered.promise;

  // Close Folio while both background RPCs are still open, then reject both after store.close().
  const { dataDir, root, session } = f;
  await f.close();
  desks.splice(desks.findIndex((desk) => desk.root === root), 1);

  releaseChecking.resolve();
  releaseSending.resolve();
  await f.bridge.drain();

  const reopened = openFolio({ DESK_DATA_DIR: dataDir }, { opener: () => session });
  desks.push({ ...reopened, root });
  const redactor = readRedactor(reopened.store);
  const comments = reopened.store.collaboration.listComments(f.id).map((row) => presentComment(row, redactor));
  expect(comments.find((c) => c.id === checkId)?.notifications).toMatchObject([
    { stageId: f.stages[0]!.id, status: "skipped", reason: "inspection_failed" },
  ]);
  expect(comments.find((c) => c.id === sendId)?.notifications).toMatchObject([
    { stageId: f.stages[1]!.id, status: "unknown", reason: "unconfirmed" },
  ]);
  expect(session.sends).toEqual([]);
});

it("isolates unexpected group exceptions without leaving stuck pending receipts or leaking error text", async () => {
  const f = await setup();
  const firstRun = f.run();
  await f.engine.deliverStage(f.id, firstRun.id, owner, { summary: "Done" });
  await f.bridge.drain();
  const secondRun = f.run();

  const runtimeSecret = ["tok", "notify", "leak", "guard"].join("_");
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const origHasPending = f.engine.hasPendingAgentArchive.bind(f.engine);
  let throwOnce = false;
  vi.spyOn(f.engine, "hasPendingAgentArchive").mockImplementation((runId) => {
    if (throwOnce && runId === firstRun.id) {
      throw new TypeError(`unexpected ${runtimeSecret}`);
    }
    return origHasPending(runId);
  });

  // Flip throwOnce only after the synchronous precheck finishes (during the post-inspectLive recheck).
  const origInspect = f.session.refreshAgent.bind(f.session);
  vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
    const result = await origInspect(id);
    if (id === firstRun.paseo_agent_id) throwOnce = true;
    return result;
  });

  const res = await f.request("POST", f.commentPath, {
    body: "Fault isolation", notifyStageIds: [f.stages[0]!.id, f.stages[1]!.id],
  });
  expect(res.status).toBe(201);
  const created = (await res.json()).comment as CommentDto;
  await f.bridge.drain();

  const settled = (await f.comments()).find((item) => item.id === created.id)!;
  expect(settled.notifications).toMatchObject([
    { stageId: f.stages[0]!.id, status: "skipped", reason: "inspection_failed" },
    { stageId: f.stages[1]!.id, status: "sent" },
  ]);
  expect(f.session.sends.map((s) => s.id)).toEqual([secondRun.paseo_agent_id]);
  expect(JSON.stringify(settled)).not.toContain(runtimeSecret);
  expect(errorSpy.mock.calls.flat().join(" ")).toContain("TypeError");
  expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(runtimeSecret);

  // Also verify unexpected failure after phase="sending" settles to unknown/unconfirmed.
  const origRemove = f.store.collaboration.removeCommentTurnDispatch.bind(f.store.collaboration);
  vi.spyOn(f.store.collaboration, "removeCommentTurnDispatch").mockImplementation((runId, msgId) => {
    if (runId === secondRun.id) throw new Error(`post-send ${runtimeSecret}`);
    origRemove(runId, msgId);
  });
  vi.spyOn(f.session, "send").mockRejectedValueOnce(Object.assign(new Error("declined"), { name: "DaemonRpcError" }));
  throwOnce = false;
  const sendFaultRes = await f.request("POST", f.commentPath, {
    body: "Sending fault", notifyStageIds: [f.stages[1]!.id],
  });
  expect(sendFaultRes.status).toBe(201);
  const sendFaultId = ((await sendFaultRes.json()).comment as CommentDto).id;
  await f.bridge.drain();
  const sendFaultSettled = (await f.comments()).find((item) => item.id === sendFaultId)!;
  expect(sendFaultSettled.notifications).toMatchObject([
    { stageId: f.stages[1]!.id, status: "unknown", reason: "unconfirmed" },
  ]);
  expect(JSON.stringify(sendFaultSettled)).not.toContain(runtimeSecret);
  expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(runtimeSecret);
});

it("keeps concurrent comment status updates orthogonal to background notification receipts", async () => {
  const f = await setup();
  const run = f.run();
  const sendEntered = Promise.withResolvers<void>();
  const releaseSend = Promise.withResolvers<void>();
  const origSend = f.session.send.bind(f.session);
  vi.spyOn(f.session, "send").mockImplementation(async (id, text, options) => {
    if (id === run.paseo_agent_id) {
      sendEntered.resolve();
      await releaseSend.promise;
    }
    await origSend(id, text, options);
  });

  const res = await f.request("POST", f.commentPath, {
    body: "Resolve while sending", kind: "question", notifyStageIds: [f.stages[0]!.id],
  });
  expect(res.status).toBe(201);
  const created = (await res.json()).comment as CommentDto;
  expect(created.status).toBe("open");

  try {
    await sendEntered.promise;
    const patched = await f.request("PATCH", `${f.commentPath}/${created.id}`, { status: "addressed" });
    expect(patched.status).toBe(200);
    expect((await patched.json()).comment.status).toBe("addressed");
  } finally {
    releaseSend.resolve();
  }

  await f.bridge.drain();
  const settled = (await f.comments()).find((item) => item.id === created.id)!;
  expect(settled.status).toBe("addressed");
  expect(settled.notifications).toMatchObject([{ stageId: f.stages[0]!.id, status: "sent" }]);
});
