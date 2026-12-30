import { afterEach, expect, it } from "vitest";
import type { TokenPermission } from "@shared/token-permissions.js";
import { insertEvidence } from "../server/domain/acceptance.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const stamp = "2026-12-01T01:00:00.000Z";
const credential = "synthetic connection credential 4827";
const prefix = "长".repeat(189);
const fullBody = `${prefix}[REDACTED]🙂${"正文".repeat(11_000)} end-of-comment`;
const longPreview = { body: `${prefix}[REDACTED]…`, bodyLength: fullBody.length, truncated: true };
const api = "http://localhost/api/agent/v1";

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    try { await desk.close(); } finally { await cleanup(desk.root); }
  }
});

async function fixture() {
  const desk = await boot();
  opened.push(desk);
  desk.session.holdWaits = true;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.secrets.set(connectionId, credential);
  await desk.bridge.watch(connectionId);
  const post = async <T>(path: string, body: object, status = 201): Promise<T> => {
    const response = await desk.app.request(`http://localhost/api${path}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
    expect(response.status).toBe(status);
    return response.json() as Promise<T>;
  };
  const { project } = await post<{ project: { id: string } }>("/projects", { name: "Linked history", defaultConnectionId: connectionId, defaultCwd: "/repo" });
  const { template } = await post<{ template: { id: string } }>("/templates", {
    name: "Reader workflow", catalogConnectionId: connectionId,
    stages: [{ name: "Read", kind: "agent", provider: "codex/gpt", autoAdvance: true }],
  });
  const task = async (title: string, templateId?: string) => (await post<{ task: { id: string } }>("/tasks", { projectId: project.id, title, templateId })).task.id;
  const child = await task("Child", template.id);
  const parent = await task("Parent");
  const grandparent = await task("Grandparent");
  const unrelated = await task("Unrelated");
  const link = (id: string, source: string, target: string) => desk.store.tasks.insertTaskLink({
    id, source_task_id: source, target_task_id: target, relation: "parent_of",
    unlock_stage_id: null, created_by: "fixture", created_at: stamp,
  });
  link("parent-child", parent, child);
  link("grandparent-parent", grandparent, parent);
  bindTaskSnapshot(desk.store, child, template.id);
  await post(`/tasks/${child}/start`, {}, 200);
  const { FOLIO_TOKEN: run, FOLIO_STAGE_RUN_ID: runId } = desk.session.creates[0]!.options.env!;
  const issue = (name: string, permissions: TokenPermission[]) => post<{ secret: string; token: { id: string } }>("/tokens", { name, permissions });
  const reader = await issue("Reader", ["tasks:read"]);
  const noRead = await issue("No task reads", ["config:read"]);

  function insert(id: string, body: string, options?: { taskId?: string; early?: boolean; hidden?: boolean; kind?: "decision" | "note" }) {
    desk.store.collaboration.insertComment({
      id, task_id: options?.taskId ?? parent, stage_run_id: null, actor_type: "human", actor_name: "Writer",
      body, created_at: options?.early ? "2026-12-01T00:00:00.000Z" : stamp,
      kind: options?.kind, internal_brief_id: options?.hidden ? "brief-private" : null,
    });
    return id;
  }
  const long = insert("early-decision", `${prefix}${credential}🙂${"正文".repeat(11_000)} end-of-comment`, { early: true, kind: "decision" });
  const short = insert("short-note", `A short note about ${credential}`);
  const hidden = insert("internal-brief", "private review marker", { kind: "decision", hidden: true });
  const own = insert("own-comment", "own-full-body ".repeat(30), { taskId: child });
  const visible = [long, short, ...Array.from({ length: 24 }, (_, i) => insert(`note-${24 - i}`, `Note ${i}`))];
  function rest(token: string, path: string, method = "GET") {
    return desk.app.request(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  }
  function args(token: string, options: Record<string, unknown>) {
    return { ...(token === run ? {} : { taskId: child }), ...options };
  }
  function mcpRequest(token: string, body: BodyInit, headers?: Record<string, string>) {
    return desk.app.request(`${api}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
  }
  function call(token: string, name: string, options: Record<string, unknown>, headers?: Record<string, string>) {
    return mcpRequest(token, rpcBody(name, options), headers);
  }
  function path(target = parent, source = child) { return `/tasks/${source}/linked/${target}`; }
  return { desk, auth, child, parent, grandparent, unrelated, run: run!, runId: runId!, reader, noRead, long, short, hidden, own, visible, rest, args, mcpRequest, call, path };
}

function rpcBody(name: string, args: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
}

async function restJson(response: Response, status = 200) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  return response.json();
}

async function mcpJson(response: Response, error?: { status: number; code: string }) {
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError ?? false).toBe(!!error);
  const payload = JSON.parse(result.content[0].text);
  if (error) expect(payload).toMatchObject(error);
  return payload;
}

it("reads the selected parent comment once and finds omitted comments from an independent chronological page", async () => {
  const f = await fixture();
  // A client with only tasks:read is a parity control, not a substitute for the stage token.
  for (const token of [f.run, f.reader.secret]) {
    const source = f.args(token, { linkedTaskId: f.parent });
    const path = f.path();
    const stage = await mcpJson(await f.call(token, "get_task_context", f.args(token, { mode: "stage" })));
    expect(stage.readMore.linkedTask).toContain("Follow readMore.comments");
    for (const mode of [undefined, "full"]) {
      const context = await restJson(await f.rest(token, `${path}${mode ? "?mode=full" : ""}`));
      expect(await mcpJson(await f.call(token, "get_linked_task", { ...source, mode }))).toEqual(context);
      if (!mode) expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThanOrEqual(49_152);
      expect(context.commentsMeta).toMatchObject({ total: f.visible.length, hasMore: true, truncatedCount: 1 });
      expect(context.comments[0]).toMatchObject({ id: f.long, ...longPreview });
      expect(context.comments.length).toBeLessThanOrEqual(20);
      expect(context.comments.some(({ id }: { id: string }) => id === f.short)).toBe(false);

      const selection = await mcpJson(await f.call(token, "get_task_comments", { ...source, commentId: context.comments[0].id }));
      expect(selection.comment).toMatchObject({ id: f.long, truncated: false, bodyLength: fullBody.length, body: fullBody });
      expect(await restJson(await f.rest(token, `${path}/comments/${f.long}`))).toEqual(selection);
      expect(context.commentsMeta).not.toHaveProperty("nextBeforeId");
      expect(context.readMore.comments).toContain("nextBeforeId");
      expect(context.readMore.comments).toContain(JSON.stringify({ taskId: f.child, linkedTaskId: f.parent }));
    }

    let beforeId: string | undefined;
    let all: string[] = [];
    for (let end = f.visible.length; end > 0; end -= 7) {
      const query = new URLSearchParams({ limit: "7" });
      if (beforeId) query.set("beforeId", beforeId);
      const page = await restJson(await f.rest(token, `${path}/comments?${query}`));
      expect(await mcpJson(await f.call(token, "get_task_comments", { ...source, limit: 7, beforeId }))).toEqual(page);
      const ids = f.visible.slice(Math.max(0, end - 7), end);
      expect(page).toMatchObject({ total: f.visible.length, hasMore: end > 7, nextBeforeId: end > 7 ? ids[0] : null });
      expect(page.comments.map(({ id }: { id: string }) => id)).toEqual(ids);
      all = [...ids, ...all];
      beforeId = page.nextBeforeId ?? undefined;
    }
    expect(all).toEqual(f.visible);
    const decisionQuery = "kind=decision&scope=task&full=false";
    const decisions = await restJson(await f.rest(token, `${path}/comments?${decisionQuery}`));
    expect(decisions).toMatchObject({ total: 1, comments: [{ id: f.long, ...longPreview }] });
    expect(await mcpJson(await f.call(token, "get_task_comments", { ...source, kind: "decision", scope: "task", full: false }))).toEqual(decisions);
    const short = await restJson(await f.rest(token, `${path}/comments/${f.short}`));
    const body = "A short note about [REDACTED]";
    expect(short.comment).toMatchObject({ body, bodyLength: body.length, truncated: false });
    expect(await mcpJson(await f.call(token, "get_task_comments", { ...source, commentId: f.short }))).toEqual(short);
  }
  const headers = { "x-folio-task-id": f.child, "x-folio-stage-run-id": f.runId };
  expect(await mcpJson(await f.call(f.reader.secret, "get_task_comments", { linkedTaskId: f.parent, commentId: f.long }, headers))).toMatchObject({ comment: { id: f.long, body: fullBody } });
  const ownPage = await restJson(await f.rest(f.run, `/tasks/${f.child}/comments?full=true`));
  expect(ownPage).toMatchObject({ comments: [{ id: f.own, body: "own-full-body ".repeat(30), truncated: false }] });
  expect(await mcpJson(await f.call(f.run, "get_task_comments", { full: true }))).toEqual(ownPage);
});

it("denies invisible comments and cursors, non-direct links, invalid inputs, and disallowed identities", async () => {
  const f = await fixture();
  async function denyRest(token: string, path: string, status: number, code: string) {
    expect(await restJson(await f.rest(token, path), status)).toMatchObject({ error: { code } });
  }
  for (const token of [f.run, f.reader.secret]) {
    const args = f.args(token, { linkedTaskId: f.parent });
    for (const id of [f.hidden, f.own, "missing-comment"]) {
      await denyRest(token, `${f.path()}/comments/${id}`, 404, "not_found");
      await denyRest(token, `${f.path()}/comments?beforeId=${id}`, 404, "not_found");
      for (const field of ["commentId", "beforeId"]) {
        await mcpJson(await f.call(token, "get_task_comments", { ...args, [field]: id }), { status: 404, code: "not_found" });
      }
    }
    for (const target of [f.child, f.grandparent, f.unrelated]) {
      await denyRest(token, f.path(target), 403, "not_linked");
      await denyRest(token, `${f.path(target)}/comments`, 403, "not_linked");
      const notLinked = { ...args, linkedTaskId: target };
      for (const name of ["get_linked_task", "get_task_comments"]) {
        await mcpJson(await f.call(token, name, notLinked), { status: 403, code: "not_linked" });
      }
    }
    for (const value of [null, "", "   ", 4, {}]) {
      await mcpJson(await f.call(token, "get_task_comments", { ...args, linkedTaskId: value }), { status: 400, code: "bad_field" });
    }
    for (const [query, input] of [["full=true", { full: true }], ["limit=", { limit: null }], ["beforeId=", { beforeId: null }], ["kind=", { kind: null }]] as const) {
      await denyRest(token, `${f.path()}/comments?${query}`, 400, "bad_field");
      await mcpJson(await f.call(token, "get_task_comments", { ...args, ...input }), { status: 400, code: "bad_field" });
    }
  }
  await denyRest(f.run, `${f.path(f.grandparent, f.parent)}/comments`, 403, "forbidden");
  await mcpJson(await f.call(f.run, "get_task_comments", { taskId: f.parent, linkedTaskId: f.grandparent }), { status: 403, code: "forbidden" });
  await denyRest(f.noRead.secret, `${f.path()}/comments`, 403, "insufficient_permission");
  await mcpJson(await f.call(f.noRead.secret, "get_task_comments", { taskId: f.child, linkedTaskId: f.parent }), { status: 403, code: "insufficient_permission" });
  // The same edge also authorizes reads in the opposite direction; no cross-task writes or run history.
  expect(await restJson(await f.rest(f.reader.secret, `${f.path(f.child, f.parent)}/comments/${f.own}`))).toMatchObject({ comment: { id: f.own } });
  await denyRest(f.run, `/tasks/${f.parent}/runs`, 403, "forbidden");
  await mcpJson(await f.call(f.run, "add_comment", { taskId: f.parent, body: "unauthorized" }), { status: 403, code: "forbidden" });

  f.desk.store.tasks.deleteTaskLink("parent-child");
  for (const token of [f.run, f.reader.secret]) {
    await denyRest(token, `${f.path()}/comments/${f.long}`, 403, "not_linked");
    await denyRest(token, f.path(), 403, "not_linked");
    for (const name of ["get_linked_task", "get_task_comments"]) {
      await mcpJson(await f.call(token, name, f.args(token, { linkedTaskId: f.parent })), { status: 403, code: "not_linked" });
    }
  }
});

it("keeps brief attachments private on linked reads, including earlier revisions and comment references", async () => {
  const f = await fixture();
  async function upload(filename: string) {
    const form = new FormData();
    form.set("file", new Blob([filename], { type: "text/plain" }), filename);
    const response = await f.desk.app.request(`http://localhost/api/tasks/${f.parent}/attachments`, authed(f.auth, { method: "POST", body: form }));
    return (await restJson(response, 201)).attachment.id as string;
  }
  const hidden = await upload("private-brief-file.txt");
  const visible = await upload("visible-file.txt");
  const { reviewBriefs, collaboration } = f.desk.store;
  reviewBriefs.insertBrief({
    id: "brief-private", task_id: f.parent, task_stage_id: null, kind: "decision", latest_rev: 2,
    next_annotation_seq: 1, status: "pending_review", active_run_id: null, approval_effect: null, created_at: stamp, updated_at: stamp,
  });
  for (const rev of [1, 2]) reviewBriefs.insertRevision({
    brief_id: "brief-private", rev, task_id: f.parent, stage_run_id: null, approval_effect: null,
    title: "Private brief", bottom_line: "Private brief", sections_json: "[]", decisions_json: "[]",
    attachment_ids_json: rev === 1 ? JSON.stringify([hidden]) : null, change_summary: "",
    addressed_annotation_ids_json: "[]", outcome: null, outcome_by: null, outcome_at: null,
    outcome_note: "", outcome_comment_id: null, actor_type: "agent", actor_name: "Writer", created_at: stamp,
  });
  const references = [{ kind: "attachment", id: hidden, label: "private-brief-file.txt" }, { kind: "attachment", id: visible, label: "visible-file.txt" }];
  collaboration.insertComment({
    id: "visible-comment", task_id: f.parent, stage_run_id: null, actor_type: "human", actor_name: "Writer", body: "See attachments", created_at: stamp,
    attachment_ids_json: JSON.stringify([hidden, visible]), refs_json: JSON.stringify(references),
  });
  const evidence = insertEvidence(f.desk.store, f.desk.store.tasks.getTask(f.parent)!, "Writer", null, {
    title: "Evidence with both attachments", kind: "note", attachmentIds: [hidden, visible],
  }, []);
  const stage = await mcpJson(await f.call(f.run, "get_task_context", { mode: "stage" }));
  const full = await mcpJson(await f.call(f.run, "get_task_context", { mode: "full" }));
  expect(stage.links).toMatchObject([{ peer: { id: f.parent }, peerAttachmentsCount: 1 }]);
  expect(full.links).toMatchObject([{ peer: { id: f.parent }, peerAttachments: [{ id: visible }] }]);
  for (const mode of [undefined, "full"]) {
    const context = await mcpJson(await f.call(f.run, "get_linked_task", { mode, linkedTaskId: f.parent }));
    expect(context.attachments.map(({ id }: { id: string }) => id)).toEqual([visible]);
    if (!mode) expect(context.attachmentsMeta.total).toBe(1);
    expect(JSON.stringify(context)).not.toContain(hidden);
    expect(JSON.stringify(context)).not.toContain("private-brief-file.txt");
  }
  const list = await restJson(await f.rest(f.run, `${f.path()}/comments`));
  expect(list.comments.at(-1)).toMatchObject({ id: "visible-comment", attachmentIds: [visible], refs: references.slice(1) });
  const selected = await restJson(await f.rest(f.run, `${f.path()}/comments/visible-comment`));
  expect(selected.comment).toEqual(list.comments.at(-1));
  expect(await mcpJson(await f.call(f.run, "get_task_comments", { linkedTaskId: f.parent, commentId: "visible-comment" }))).toEqual(selected);
  expect(await restJson(await f.rest(f.run, `${f.path()}/attachments/${hidden}`), 404)).toMatchObject({ error: { code: "not_found" } });
  const file = await f.rest(f.run, `${f.path()}/attachments/${visible}`);
  expect(file.status).toBe(200);
  expect(await file.text()).toBe("visible-file.txt");
  const own = await restJson(await f.rest(f.reader.secret, `/tasks/${f.parent}/comments/visible-comment`));
  expect(own.comment).toMatchObject({ attachmentIds: [hidden, visible], refs: references });
  const linkedEvidence = await restJson(await f.rest(f.reader.secret, `${f.path()}?mode=full`));
  expect(linkedEvidence.evidences).toMatchObject([{ id: evidence.id, attachmentIds: [visible] }]);
  expect(await mcpJson(await f.call(f.reader.secret, "get_linked_task", { taskId: f.child, linkedTaskId: f.parent, mode: "full" }))).toEqual(linkedEvidence);
  const ownEvidence = await restJson(await f.rest(f.reader.secret, `/tasks/${f.parent}/context?mode=full`));
  expect(ownEvidence.evidences).toMatchObject([{ id: evidence.id, attachmentIds: [hidden, visible] }]);
});

it("omits private audit comment references without altering public replies or source-task reads", async () => {
  const f = await fixture();
  const input = {
    id: "visible-follow-up", task_id: f.parent, stage_run_id: null, actor_type: "human" as const, actor_name: "Writer", body: "Public follow-up", created_at: stamp,
    parent_comment_id: f.hidden, target_item_id: "private-item", resolved_by_comment_id: f.hidden, superseded_by_comment_id: f.hidden,
    items_json: JSON.stringify([
      { id: "item-1", text: "Private resolution link", resolvedByCommentId: f.hidden },
      { id: "item-2", text: "Public resolution link", resolvedByCommentId: f.short },
    ]),
  };
  f.desk.store.collaboration.insertComment(input);
  const maskedRefs = { id: input.id, parentCommentId: null, targetItemId: null, resolvedByCommentId: null, supersededByCommentId: null,
    items: [{ id: "item-1", resolvedByCommentId: null }, { id: "item-2", resolvedByCommentId: f.short }] };
  for (const token of [f.run, f.reader.secret]) {
    const args = f.args(token, { linkedTaskId: f.parent });
    const one = await restJson(await f.rest(token, `${f.path()}/comments/${input.id}`));
    expect(one.comment).toMatchObject(maskedRefs);
    expect(await mcpJson(await f.call(token, "get_task_comments", { ...args, commentId: input.id }))).toEqual(one);
    for (const [name, suffix] of [["get_linked_task", "?mode=full"], ["get_task_comments", "/comments"]] as const) {
      const page = await restJson(await f.rest(token, `${f.path()}${suffix}`));
      expect(page.comments.find(({ id }: { id: string }) => id === input.id)).toMatchObject(maskedRefs);
      expect(await mcpJson(await f.call(token, name, { ...args, ...(name === "get_linked_task" ? { mode: "full" } : {}) }))).toEqual(page);
    }
  }
  const { comment } = await restJson(await f.rest(f.reader.secret, `/tasks/${f.parent}/comments/${input.id}`));
  expect(comment).toMatchObject({ parentCommentId: f.hidden, targetItemId: "private-item", resolvedByCommentId: f.hidden, supersededByCommentId: f.hidden,
    items: [{ resolvedByCommentId: f.hidden }, { resolvedByCommentId: f.short }] });
});

it.each(["revoked", "replaced"])("rejects linked history when the source run is %s during the MCP body read", async (change) => {
  const f = await fixture();
  function heldCall(token: string, name: string, params: Record<string, unknown>) {
    const pulled = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulled.resolve();
        await gate.promise;
        controller.enqueue(new TextEncoder().encode(rpcBody(name, f.args(token, { linkedTaskId: f.parent, ...params }))));
        controller.close();
      },
    }, { highWaterMark: 0 });
    return { response: f.mcpRequest(token, stream), pulled: pulled.promise, release: gate.resolve };
  }
  const calls = [
    heldCall(f.run, "get_linked_task", { mode: "full" }),
    heldCall(f.run, "get_task_comments", { commentId: f.long }),
    heldCall(f.reader.secret, "get_task_comments", { commentId: f.long }),
  ];
  try {
    await Promise.all(calls.map(({ pulled }) => pulled));
    if (change === "revoked") {
      f.desk.store.auth.revokeRunTokens(f.runId, stamp);
    } else {
      const run = f.desk.store.runs.getStageRun(f.runId)!;
      f.desk.store.runs.insertStageRun({ ...run, id: "new-run", attempt: run.attempt + 1 });
      f.desk.store.tasks.updateTask(f.child, { current_run_id: "new-run", updated_at: stamp });
    }
    f.desk.store.auth.revokeToken(f.reader.token.id, stamp);
  } finally {
    for (const { release } of calls) release();
  }
  for (const { response } of calls) await mcpJson(await response, { status: 401, code: "agent_auth" });
  for (const path of [f.path(), `${f.path()}/comments/${f.long}`]) {
    expect(await restJson(await f.rest(f.run, path), 401)).toMatchObject({ error: { code: "agent_auth" } });
  }
});
