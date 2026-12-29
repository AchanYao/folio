import { afterEach, describe, expect, it } from "vitest";
import { runToolCli } from "../cli/agent-tool.js";
import { onFolioEvent } from "../server/events/bus.js";
import type { CommentDto } from "../shared/dto/collaboration.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const unlisten: Array<() => void> = [];
const owner = { kind: "human", name: "Owner" } as const;
const okBody = "汉".repeat(20_000);
const longBody = `${okBody}界`;
const zh = "评论太长（当前 20001 个字符，上限 20000）。";
const en = "Comment is too long (length 20001, max 20000).";
const mcpPath = "/api/agent/v1/mcp";

afterEach(async () => {
  for (const off of unlisten.splice(0)) off();
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function fixture(setup = false) {
  const desk = await boot();
  opened.push(desk);
  const { app, store, session, engine, bridge } = desk;
  const auth = await login(app, desk.passphrase);
  const human = (route: string, data: unknown, language?: string) => app.request(`http://localhost${route}`, authed(auth, {
    method: "POST", body: JSON.stringify(data), headers: language ? { "x-folio-language": language } : undefined,
  }));
  const issue = async (name: string, permissions?: string[]) => (await created<{ secret: string }>(
    await human("/api/tokens", { name, permissions }),
  )).secret;
  const connectionId = catalogConnectionFor(store);
  session.holdWaits = true;
  await bridge.watch(connectionId);
  const { project } = await created<{ project: { id: string } }>(await human("/api/projects", {
    name: "Comment limit", defaultConnectionId: connectionId, defaultCwd: "/repo",
  }));
  const { template } = await created<{ template: { id: string } }>(await human("/api/templates", {
    name: "Comment limit", catalogConnectionId: connectionId,
    stages: [{ kind: "agent", name: "Review", provider: "codex/gpt", allowAgentSubmitSetupProposal: setup }],
  }));
  const createTask = async (title: string, templateId?: string) => (await created<{ task: { id: string } }>(
    await human("/api/tasks", { projectId: project.id, title, templateId }),
  )).task.id;
  const taskId = await createTask("Comment boundary", template.id);
  expect((await human(`/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const runId = store.tasks.getTask(taskId)!.current_run_id!;
  const stageId = store.runs.getStageRun(runId)!.task_stage_id;
  const admin = await issue("Writer");
  const run = bindRunToken(store, runId);
  const restPath = `/api/agent/v1/tasks/${taskId}/comments`;
  const mcpPayload = (token: string, args: Record<string, unknown>) => rpc("tools/call", {
    name: "add_comment", arguments: { ...(token === admin ? { taskId } : {}), ...args },
  });
  const request = (path: string, token: string, body: string | ReadableStream<Uint8Array>, language?: string) => app.request(
    new Request(`http://localhost${path}`, {
      method: "POST", body, duplex: "half",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(language ? { "x-folio-language": language } : {}) },
    } as RequestInit),
  );
  const events: unknown[] = [];
  unlisten.push(onFolioEvent((event) => {
    if (event.taskId === taskId && event.type === "comment.created") events.push(event.payload?.commentId);
  }));
  const snapshot = () => ({
    seq: store.tasks.getTask(taskId)?.next_comment_seq,
    comments: store.collaboration.listComments(taskId),
    activity: store.collaboration.listActivity(taskId),
    events: [...events], sends: session.sends.length,
  });
  return {
    ...desk, human, createTask, issue, taskId, stageId, runId, admin, run, snapshot, events, request, restPath, mcpPayload,
    post: (data: unknown, language?: string) => human(`/api/tasks/${taskId}/comments`, data, language),
    rest: (token: string, args: Record<string, unknown>, language?: string) => request(restPath, token, JSON.stringify(args), language),
    mcp: (token: string, args: Record<string, unknown>, language?: string) => request(mcpPath, token, mcpPayload(token, args), language),
    closeTask: () => engine.closeTask(taskId, owner, { reason: "Close boundary task", expectedRunId: runId }),
  };
}

async function created<T>(response: Response): Promise<T> {
  const body = await response.json();
  expect(response.status, response.ok ? undefined : JSON.stringify(body)).toBe(201);
  return body as T;
}

function rpc(method: string, params: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: "2.0", id: 7, method, params });
}

async function toolValue(response: Response, failed = false) {
  expect(response.status).toBe(200);
  const envelope = await response.json();
  const text = envelope.result?.content?.[0]?.text;
  expect(envelope).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: expect.any(String) }], ...(failed ? { isError: true } : {}) } });
  return JSON.parse(text);
}

async function httpError(response: Response, status: number, code: string, message?: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: { code, message: message ?? expect.any(String) } });
}

describe("comment body limits at the API boundary", () => {
  it("does not consume a human submission or notify/resolve/supersede until the corrected body commits", async () => {
    const f = await fixture();
    const saved = async (data: unknown) => (await created<{ comment: CommentDto }>(await f.post(data))).comment;
    const question = await saved({ body: "Question", kind: "question", items: [{ text: "Check the boundary", kind: "change_request" }] });
    const decision = await saved({ body: "Old decision", kind: "decision" });
    const before = f.snapshot();
    const label = "@#1 Review";
    const exact = `${label} ${okBody.slice(label.length + 1)}`;
    const args = {
      body: `  ${exact}界  `, submissionId: "same-human-submission", notifyStageIds: [f.stageId],
      mentions: [{ stageId: f.stageId, label, start: 0, end: label.length }],
      resolves: [{ commentId: question.id }, { commentId: question.id, itemId: "1" }],
      kind: "decision", supersedesCommentId: decision.id,
    };
    await httpError(await f.post(args), 400, "bad_field", zh);
    for (const language of ["zh-CN", "en"] as const) {
      const response = await f.post(args, language);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: {
        code: "bad_field", message: language === "en" ? en : zh,
        translations: { "zh-CN": { message: zh }, en: { message: en } },
      } });
    }
    await f.bridge.drain();
    expect(f.snapshot()).toEqual(before);

    const corrected = { ...args, body: `  ${exact}  ` };
    const comment = await saved(corrected);
    expect(comment).toMatchObject({ body: exact, seq: before.seq, mentions: args.mentions });
    await f.bridge.drain();
    const rows = f.store.collaboration;
    expect(rows.getComment(question.id)).toMatchObject({ status: "addressed", resolved_by_comment_id: comment.id });
    expect(JSON.parse(rows.getComment(question.id)!.items_json!)).toMatchObject([{ status: "addressed", resolvedByCommentId: comment.id }]);
    expect(rows.getComment(decision.id)).toMatchObject({ status: "superseded", superseded_by_comment_id: comment.id });
    expect(f.session.sends.map(({ messageId }) => messageId)).toEqual([`comment:${comment.id}:${f.stageId}`]);
    expect(f.events).toEqual([...before.events, comment.id]);

    await f.closeTask();
    const committed = f.snapshot();
    await httpError(await f.post(args), 400, "bad_field", zh);
    const replay = await f.post(corrected);
    expect(replay.status).toBe(200);
    expect((await replay.json()).comment).toMatchObject({ id: comment.id, seq: comment.seq, body: exact, notifications: [{ status: "sent", stageId: f.stageId }] });
    await f.bridge.drain();
    expect(f.snapshot()).toEqual(committed);
    await httpError(await f.human("/api/tasks/tsk_missing/comments", { body: longBody }), 400, "bad_field", zh);
  });

  it.each(["rest/admin", "rest/run", "mcp/admin", "mcp/run"] as const)("applies trimmed UTF-16 limits without changing replay order (%s)", async (surface) => {
    const f = await fixture();
    const token = surface.endsWith("/admin") ? f.admin : f.run;
    const isMcp = surface.startsWith("mcp");
    const send = isMcp ? f.mcp : f.rest;
    const save = async (response: Response) => isMcp
      ? (await toolValue(response)).comment as CommentDto
      : (await created<{ comment: CommentDto }>(response)).comment;
    const padded = `  ${okBody}  `;
    const nonBmp = `${"a".repeat(19_999)}😀`;
    const bmp = `${"a".repeat(19_999)}汉`;
    // JSON Schema counts code points on the untrimmed input; the route does not run that preflight.
    expect([padded, nonBmp, bmp, longBody].map((body) => Array.from(body).length)).toEqual([20_004, 20_000, 20_000, 20_001]);
    const before = f.snapshot();
    for (const [body, language] of [[longBody, undefined], [nonBmp, "zh-CN"]] as const) {
      const response = await send(token, { body, idempotencyKey: "corrected" }, language);
      if (isMcp) expect(await toolValue(response, true)).toEqual({ status: 400, code: "bad_field", message: en });
      else await httpError(response, 400, "bad_field", en);
    }
    expect(f.snapshot()).toEqual(before);
    const first = await save(await send(token, { body: padded, idempotencyKey: "corrected" }));
    const second = await save(await send(token, { body: bmp }));
    expect(first).toMatchObject({ body: okBody, seq: before.seq });
    expect(second).toMatchObject({ body: bmp, seq: first.seq! + 1 });
    expect(f.events).toEqual([first.id, second.id]);
    expect(f.session.sends).toEqual([]);
    const written = f.snapshot();

    const replay = await send(token, { body: longBody, idempotencyKey: "corrected" });
    expect(replay.status).toBe(200);
    expect((isMcp ? await toolValue(replay) : await replay.json()).comment).toEqual(first);
    if (isMcp) {
      for (const args of [{}, { body: "  " }, { body: 123 }]) {
        expect(await toolValue(await send(token, { ...args, idempotencyKey: "corrected" }), true))
          .toMatchObject({ status: 400, code: "bad_field" });
      }
    }
    expect(f.snapshot()).toEqual(written);
  });

  it("counts the redacted setup comment, not the original request or the active run alone", async () => {
    const f = await fixture(true);
    const growing = `${"a".repeat(19_992)} token=${"x"}`;
    const shrinking = `${"a".repeat(19_983)} token=${"x".repeat(11)}`;
    const before = f.snapshot();
    await httpError(await f.rest(f.run, { body: growing }), 400, "bad_field", "Comment is too long (length 20009, max 20000).");
    expect(await toolValue(await f.mcp(f.admin, { body: shrinking, stageRunId: null }), true)).toEqual({ status: 400, code: "bad_field", message: en });
    expect(f.snapshot()).toEqual(before);
    const result = await toolValue(await f.mcp(f.run, { body: shrinking }));
    expect(result.comment.body).toBe(`${"a".repeat(19_983)} token=[REDACTED]`);
    const unattributed = await created<{ comment: CommentDto }>(await f.rest(f.admin, { body: growing, stageRunId: null }));
    expect(f.store.collaboration.getComment(unattributed.comment.id)).toMatchObject({ body: growing, stage_run_id: null });
    expect(unattributed.comment.body).toBe(`${"a".repeat(19_992)} token=[REDACTED]`);

    const proposal = await f.request(`/api/agent/v1/tasks/${f.taskId}/setup-proposal`, f.run, JSON.stringify({
      templates: [{ key: "flow", name: `  ${"流".repeat(81)}  `, catalogConnectionId: catalogConnectionFor(f.store), stages: [{ name: "Build", kind: "agent", provider: "codex/gpt" }] }],
    }), "zh-CN");
    await httpError(proposal, 400, "bad_field", "Workflow name is too long (length 81, max 80).");
    expect(f.store.setupProposals.latestSetupProposal(f.taskId)).toBeNull();
  });

  it.each(["revoke", "close"] as const)("keeps %s ahead of replay after authentication but before the request body arrives", async (change) => {
    const f = await fixture();
    const args = { idempotencyKey: "existing", body: longBody };
    const first = await created<{ comment: CommentDto }>(await f.rest(f.run, { ...args, body: "Saved before the race" }));
    expect((await toolValue(await f.mcp(f.run, args))).comment).toEqual(first.comment);
    const otherTask = await f.createTask("Other existing task");
    expect(await toolValue(await f.mcp(f.run, { ...args, taskId: otherTask }), true)).toMatchObject({ status: 403, code: "forbidden" });
    await httpError(await f.request(`/api/agent/v1/tasks/${otherTask}/comments`, f.run, JSON.stringify(args)), 403, "forbidden");
    await httpError(await f.request("/api/agent/v1/tasks/tsk_missing/comments", f.admin, JSON.stringify(args)), 404, "not_found");
    await httpError(await f.mcp(f.admin, { ...args, body: "a".repeat(1024 * 1024) }), 413, "too_large");

    const restBody = holdBody(JSON.stringify(args));
    const mcpBody = holdBody(f.mcpPayload(f.run, args));
    const rest = f.request(f.restPath, f.run, restBody.stream);
    const mcp = f.request(mcpPath, f.run, mcpBody.stream);
    const afterChange = await (async () => {
      try {
        await Promise.all([waitForRead(restBody.started, rest), waitForRead(mcpBody.started, mcp)]);
        if (change === "close") await f.closeTask();
        else f.store.auth.revokeRunTokens(f.runId, new Date().toISOString());
        return f.snapshot();
      } finally {
        restBody.release();
        mcpBody.release();
      }
    })();
    await httpError(await rest, 401, "agent_auth");
    const denied = change === "close" ? { status: 409, code: "task_closed" } : { status: 401, code: "agent_auth" };
    expect(await toolValue(await mcp, true)).toEqual({ ...denied, message: expect.any(String) });
    await httpError(await f.rest(f.run, args), 401, "agent_auth");
    await httpError(await f.mcp(f.run, args), 401, "agent_auth");
    if (change === "close") {
      await httpError(await f.rest(f.admin, args), 409, "task_closed");
      expect(await toolValue(await f.mcp(f.admin, args), true)).toMatchObject(denied);
    }
    expect(f.snapshot()).toEqual(afterChange);
  });

  it("makes the live schema discoverable through the CLI for writers only", async () => {
    const f = await fixture();
    const reader = await f.issue("Reader", ["tasks:read"]);
    const info = async (token: string) => {
      let output = "";
      const code = await runToolCli(["info", "add_comment"], {
        env: { FOLIO_BASE_URL: "http://localhost", FOLIO_TOKEN: token },
        cwd: process.cwd(), homedir: "/nonexistent-home",
        fetchImpl: async (url, init) => f.app.request(url, init),
        stdin: { isTTY: true, readAll: async () => "" },
        stdout: { write: (value) => { output += value; return true; } },
        stderr: { write: () => true },
      });
      return { code, output };
    };
    for (const token of [f.admin, f.run]) {
      const { code, output } = await info(token);
      expect(code).toBe(0);
      expect(output).toContain('"maxLength": 20000');
      expect(output).toContain("20000 UTF-16 code units after trimming leading and trailing whitespace");
    }
    expect((await info(reader)).code).toBe(1);
  });
});

function holdBody(payload: string) {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      started.resolve();
      await released.promise;
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  }, { highWaterMark: 0 });
  return { stream, started: started.promise, release: released.resolve };
}

async function waitForRead(started: Promise<void>, response: Response | Promise<Response>) {
  await Promise.race([started, Promise.resolve(response).then(({ status }) => {
    throw new Error(`Request returned ${status} before reading the body`);
  })]);
}
