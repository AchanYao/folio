import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };
type CommentView = {
  id: string;
  seq: number;
  ref: string;
  kind: string;
  status: string | null;
  items: Array<{ id: string; status: string; resolvedByCommentId: string | null }>;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolvedByCommentId: string | null;
  supersededByCommentId: string | null;
};
type ErrorBody = { error: { code: string; message: string } };
type ToolDef = {
  name: string;
  description?: string;
  inputSchema: { type?: string; properties?: Record<string, { type?: string | string[]; description?: string; enum?: string[] }> };
};

describe("comment kind/status validation across human REST, agent REST and MCP", () => {
  it("enforces valid and invalid (kind, status) pairs on create across all three write entries", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await createProject(desk, auth, "状态校验", connectionId);
    const templateId = await createTemplate(desk, auth);
    const taskId = await createTask(desk, auth, projectId, "评论状态组合", templateId);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const adminToken = await issueToken(desk, auth, "状态校验管理员");

    const createViaHuman = async (payload: Record<string, unknown>) => {
      const res = await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/comments`, payload);
      return { status: res.status, body: await res.json() as { comment?: CommentView } & Partial<ErrorBody> };
    };
    const createViaAgent = async (payload: Record<string, unknown>) => {
      const res = await sendAgent(desk, adminToken, "POST", `/api/agent/v1/tasks/${taskId}/comments`, payload);
      return { status: res.status, body: await res.json() as { comment?: CommentView } & Partial<ErrorBody> };
    };
    const createViaMcp = async (payload: Record<string, unknown>) => {
      const res = await rpc(desk, runToken, "tools/call", { name: "add_comment", arguments: payload });
      const text = res.body.result?.content?.[0]?.text ?? "{}";
      const parsed = JSON.parse(text) as { comment?: CommentView; code?: string; message?: string };
      return {
        status: res.body.result?.isError ? 400 : 201,
        body: res.body.result?.isError
          ? { error: { code: parsed.code ?? "", message: parsed.message ?? "" } }
          : { comment: parsed.comment },
      };
    };

    const entries = [
      { name: "human", call: createViaHuman },
      { name: "agent", call: createViaAgent },
      { name: "mcp", call: createViaMcp },
    ] as const;

    const invalidCases: Array<{ label: string; payload: Record<string, unknown>; zhText: RegExp; enText: RegExp }> = [
      { label: "omitted kind (defaults note) + open", payload: { body: "x", status: "open" }, zhText: /提问|变更要求/, enText: /question or change_request.*open/i },
      { label: "omitted kind (defaults note) + addressed", payload: { body: "x", status: "addressed" }, zhText: /提问|变更要求/, enText: /question or change_request.*addressed/i },
      { label: "omitted kind (defaults note) + superseded", payload: { body: "x", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "note + open", payload: { body: "x", kind: "note", status: "open" }, zhText: /提问|变更要求/, enText: /question or change_request.*open/i },
      { label: "note + addressed", payload: { body: "x", kind: "note", status: "addressed" }, zhText: /提问|变更要求/, enText: /question or change_request.*addressed/i },
      { label: "note + superseded", payload: { body: "x", kind: "note", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "review + open", payload: { body: "x", kind: "review", status: "open" }, zhText: /items|省略/, enText: /Omit status.*items/i },
      { label: "review + addressed", payload: { body: "x", kind: "review", status: "addressed" }, zhText: /省略/, enText: /Omit status/i },
      { label: "review + superseded", payload: { body: "x", kind: "review", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "handoff + open", payload: { body: "x", kind: "handoff", status: "open" }, zhText: /提问|变更要求/, enText: /question or change_request.*open/i },
      { label: "handoff + addressed", payload: { body: "x", kind: "handoff", status: "addressed" }, zhText: /提问|变更要求/, enText: /question or change_request.*addressed/i },
      { label: "handoff + superseded", payload: { body: "x", kind: "handoff", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "decision + open", payload: { body: "x", kind: "decision", status: "open" }, zhText: /items|省略/, enText: /Omit status.*items/i },
      { label: "decision + addressed", payload: { body: "x", kind: "decision", status: "addressed" }, zhText: /决定/, enText: /decisions only allow/i },
      { label: "question + null", payload: { body: "x", kind: "question", status: null }, zhText: /不能设为空|提问/, enText: /cannot be set to null/i },
      { label: "question + superseded", payload: { body: "x", kind: "question", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "change_request + null", payload: { body: "x", kind: "change_request", status: null }, zhText: /不能设为空|变更要求/, enText: /cannot be set to null/i },
      { label: "change_request + superseded", payload: { body: "x", kind: "change_request", status: "superseded" }, zhText: /决定/, enText: /Only decision/i },
      { label: "decision + empty string", payload: { body: "x", kind: "decision", status: "" }, zhText: /状态不合法/, enText: /Comment status is invalid/i },
    ];

    const initialCount = desk.store.collaboration.listComments(taskId).length;
    for (const entry of entries) {
      for (const testCase of invalidCases) {
        const result = await entry.call(testCase.payload);
        expect(result.status, `${entry.name}: ${testCase.label}`).toBe(400);
        expect(result.body.error?.code, `${entry.name}: ${testCase.label}`).toBe("bad_field");
        const expectedText = entry.name === "human" ? testCase.zhText : testCase.enText;
        expect(result.body.error?.message ?? "", `${entry.name}: ${testCase.label}`).toMatch(expectedText);
      }
    }
    expect(desk.store.collaboration.listComments(taskId)).toHaveLength(initialCount);

    const validCases: Array<{ label: string; payload: Record<string, unknown>; expectedStatus: string | null }> = [
      { label: "note default", payload: { body: "说明默认" }, expectedStatus: null },
      { label: "note explicit null", payload: { body: "说明空", kind: "note", status: null }, expectedStatus: null },
      { label: "review with items and omitted status", payload: { body: "审查条目", kind: "review", items: [{ text: "条目一", kind: "question" }] }, expectedStatus: null },
      { label: "handoff default", payload: { body: "交接默认", kind: "handoff" }, expectedStatus: null },
      { label: "decision default", payload: { body: "决定默认", kind: "decision" }, expectedStatus: null },
      { label: "decision explicit null", payload: { body: "决定空", kind: "decision", status: null }, expectedStatus: null },
      { label: "decision explicit superseded", payload: { body: "已替代决定", kind: "decision", status: "superseded" }, expectedStatus: "superseded" },
      { label: "question default", payload: { body: "提问默认", kind: "question" }, expectedStatus: "open" },
      { label: "question explicit addressed", payload: { body: "提问已答", kind: "question", status: "addressed" }, expectedStatus: "addressed" },
      { label: "change_request explicit open", payload: { body: "变更待办", kind: "change_request", status: "open" }, expectedStatus: "open" },
    ];

    for (const testCase of validCases) {
      const res = await createViaAgent(testCase.payload);
      expect(res.status, testCase.label).toBe(201);
      expect(res.body.comment?.status, testCase.label).toBe(testCase.expectedStatus);
    }
  });

  it("enforces resolves pre-validation atomically, supports item resolution on non-todo parents and keeps legacy rows compatible", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await createProject(desk, auth, "历史兼容", connectionId);
    const templateId = await createTemplate(desk, auth);
    const taskId = await createTask(desk, auth, projectId, "评论历史与核销", templateId);
    expect((await sendHuman(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const adminToken = await issueToken(desk, auth, "历史兼容管理员");
    const agentBase = `/api/agent/v1/tasks/${taskId}/comments`;
    const humanBase = `/api/tasks/${taskId}/comments`;

    const decisionRes = await sendHuman(desk, auth, "POST", humanBase, {
      body: "生效决定", kind: "decision", items: [{ text: "附带待办", kind: "question" }],
    });
    const decision = (await decisionRes.json() as { comment: CommentView }).comment;
    const noteRes = await sendHuman(desk, auth, "POST", humanBase, { body: "普通说明", kind: "note" });
    const note = (await noteRes.json() as { comment: CommentView }).comment;
    const supersededDecisionRes = await sendHuman(desk, auth, "POST", humanBase, {
      body: "已替代决定", kind: "decision", status: "superseded",
    });
    const supersededDecision = (await supersededDecisionRes.json() as { comment: CommentView }).comment;

    const countBeforeBadResolve = desk.store.collaboration.listComments(taskId).length;
    for (const targetId of [decision.id, note.id, supersededDecision.id]) {
      const badResolve = await sendAgent(desk, adminToken, "POST", agentBase, {
        body: "试图核销非待办评论", resolves: [{ commentId: targetId }],
      });
      expect(badResolve.status).toBe(400);
      expect((await badResolve.json() as ErrorBody).error.code).toBe("bad_field");
    }
    expect(desk.store.collaboration.listComments(taskId)).toHaveLength(countBeforeBadResolve);

    // Resolving an item under a non-todo parent comment remains allowed.
    const itemResolve = await sendAgent(desk, adminToken, "POST", agentBase, {
      body: "核销决定下的条目", resolves: [{ commentId: decision.id, itemId: "1" }],
    });
    expect(itemResolve.status).toBe(201);
    expect(desk.store.collaboration.getComment(decision.id)?.status).toBeNull();
    const afterItemResolve = await sendHuman(desk, auth, "GET", `/api/tasks/${taskId}`, undefined);
    const detailJson = await afterItemResolve.json() as { comments: CommentView[] };
    expect(detailJson.comments.find((c) => c.id === decision.id)?.items[0]?.status).toBe("addressed");

    // Non-decision PATCH with superseded status or supersededByCommentId must fail.
    for (const payload of [
      { status: "superseded" },
      { supersededByCommentId: decision.id },
      { status: "superseded", supersededByCommentId: decision.id },
    ]) {
      const humanBad = await sendHuman(desk, auth, "PATCH", `${humanBase}/${note.id}`, payload);
      expect(humanBad.status).toBe(400);
      expect((await humanBad.json() as ErrorBody).error.message).toContain("决定");
      const agentBad = await sendAgent(desk, adminToken, "PATCH", `${agentBase}/${note.id}`, payload);
      expect(agentBad.status).toBe(400);
      const mcpBad = await rpc(desk, runToken, "tools/call", {
        name: "update_comment_status", arguments: { commentId: note.id, ...payload },
      });
      expect(mcpBad.body.result?.isError).toBe(true);
    }

    // Seed legacy historical rows directly in SQLite.
    const seedLegacy = (id: string, kind: "decision" | "review", status: "open" | "addressed", body: string) => {
      desk.store.collaboration.insertComment({
        id, task_id: taskId, stage_run_id: null, actor_type: "agent", actor_name: "LegacyAgent",
        body, created_at: "2026-12-19T00:00:00.000Z", kind, status, scope: "task",
        resolved_by: status === "addressed" ? "LegacyAgent" : null,
        resolved_at: status === "addressed" ? "2026-12-19T00:00:00.000Z" : null,
      });
    };
    seedLegacy("cmt_leg_dec_open", "decision", "open", "历史待处理决定");
    seedLegacy("cmt_leg_dec_done", "decision", "addressed", "历史已解决决定");
    seedLegacy("cmt_leg_rev_open", "review", "open", "历史待处理审查");
    seedLegacy("cmt_leg_rev_done", "review", "addressed", "历史已解决审查");

    // Read side remains compatible: legacy decision:addressed stays in activeDecisions, legacy open rows show up in open filter.
    const ctxRes = await sendAgent(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`, undefined);
    expect(ctxRes.status).toBe(200);
    const ctx = await ctxRes.json() as { commentContext: { activeDecisions: Array<{ id: string }>; openFollowUps: Array<{ id: string }> } };
    const activeIds = ctx.commentContext.activeDecisions.map((item) => item.id);
    expect(activeIds).toEqual(expect.arrayContaining([decision.id, "cmt_leg_dec_open", "cmt_leg_dec_done"]));
    expect(activeIds).not.toContain(supersededDecision.id);
    expect(ctx.commentContext.openFollowUps.map((item) => item.id)).toEqual(
      expect.arrayContaining(["cmt_leg_dec_open", "cmt_leg_rev_open"]),
    );

    const filterRes = await sendAgent(desk, adminToken, "GET", `${agentBase}?kind=review&status=open`, undefined);
    expect(filterRes.status).toBe(200);
    expect(((await filterRes.json()) as { comments: CommentView[] }).comments.map((c) => c.id)).toContain("cmt_leg_rev_open");

    // Legacy open review can be resolved via resolves or cleared to null; once null, it cannot revert to open/addressed.
    const cleanupResolve = await sendAgent(desk, adminToken, "POST", agentBase, {
      body: "清理历史待处理审查", resolves: [{ commentId: "cmt_leg_rev_open" }],
    });
    expect(cleanupResolve.status).toBe(201);
    expect(desk.store.collaboration.getComment("cmt_leg_rev_open")?.status).toBe("addressed");

    const clearReview = await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_rev_done`, { status: null });
    expect(clearReview.status).toBe(200);
    expect((await clearReview.json() as { comment: CommentView }).comment.status).toBeNull();
    expect((await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_rev_done`, { status: "open" })).status).toBe(400);
    expect((await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_rev_done`, { status: "addressed" })).status).toBe(400);

    // Clearing legacy decision:addressed -> null logs accurate reactivation wording (not "标为待处理").
    const clearDecision = await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_dec_done`, { status: null });
    expect(clearDecision.status).toBe(200);
    expect((await clearDecision.json() as { comment: CommentView }).comment).toMatchObject({
      status: null, resolvedBy: null, resolvedAt: null,
    });
    // Superseding a legacy decision:open clears residual resolved_* fields.
    const supersedeLegacy = await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_dec_open`, { status: "addressed" });
    expect(supersedeLegacy.status).toBe(200);
    const supersededAfterAddressed = await sendHuman(desk, auth, "PATCH", `${humanBase}/cmt_leg_dec_open`, {
      status: "superseded", supersededByCommentId: decision.id,
    });
    expect(supersededAfterAddressed.status).toBe(200);
    expect((await supersededAfterAddressed.json() as { comment: CommentView }).comment).toMatchObject({
      status: "superseded", resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: decision.id,
    });

    // Follow-up comment rejects null and superseded on PATCH; itemUpdates-only continues to work on non-todo comments.
    const questionRes = await sendHuman(desk, auth, "POST", humanBase, { body: "确认问题", kind: "question" });
    const question = (await questionRes.json() as { comment: CommentView }).comment;
    expect((await sendHuman(desk, auth, "PATCH", `${humanBase}/${question.id}`, { status: null })).status).toBe(400);
    expect((await sendHuman(desk, auth, "PATCH", `${humanBase}/${question.id}`, { status: "superseded" })).status).toBe(400);
    expect((await sendHuman(desk, auth, "PATCH", `${humanBase}/${decision.id}`, {
      itemUpdates: [{ itemId: "1", status: "open" }],
    })).status).toBe(200);

    // Check activity wording for null resets.
    const afterDetail = await (await sendHuman(desk, auth, "GET", `/api/tasks/${taskId}`, undefined)).json() as {
      activity: Array<{ kind: string; body: string }>;
    };
    const decSeq = desk.store.collaboration.getComment("cmt_leg_dec_done")!.seq;
    const revSeq = desk.store.collaboration.getComment("cmt_leg_rev_done")!.seq;
    const reopenLogs = afterDetail.activity.filter((a) => a.kind === "comment_reopened");
    expect(reopenLogs.find((a) => a.body.includes(`#C${decSeq}`))?.body).toBe(`将决定评论 #C${decSeq} 恢复为生效状态。`);
    expect(reopenLogs.find((a) => a.body.includes(`#C${revSeq}`))?.body).toBe(`已恢复评论 #C${revSeq} 的默认状态。`);
  });

  it("documents comment status defaults and restrictions in flat MCP schemas", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const adminToken = await issueToken(desk, auth, "schema管理员");
    const res = await rpc(desk, adminToken, "tools/list", {});
    const tools = (res.body.result as { tools?: ToolDef[] }).tools ?? [];
    const add = tools.find((t) => t.name === "add_comment")!;
    const update = tools.find((t) => t.name === "update_comment_status")!;
    const get = tools.find((t) => t.name === "get_task_comments")!;

    expect(add.inputSchema.properties?.status?.type).toEqual(["string", "null"]);
    expect(add.inputSchema.properties?.status?.enum).toBeUndefined();
    expect(add.inputSchema.properties?.status?.description).toMatch(/question\/change_request/);
    expect(add.inputSchema.properties?.status?.description).toMatch(/decision/);
    expect(add.inputSchema.properties?.status?.description).toMatch(/note\/review\/handoff/);
    expect(add.inputSchema.properties?.kind?.description).toMatch(/items/);
    expect(add.inputSchema.properties?.items?.description).toMatch(/non-actionable/);

    expect(update.inputSchema.properties?.status?.type).toEqual(["string", "null"]);
    expect(update.inputSchema.properties?.status?.enum).toBeUndefined();
    expect(update.inputSchema.properties?.status?.description).toMatch(/question\/change_request/);
    expect(update.inputSchema.properties?.status?.description).toMatch(/decision/);
    expect(update.inputSchema.properties?.status?.description).toMatch(/note\/review\/handoff/);

    expect(get.inputSchema.properties?.status?.enum).toEqual(["open", "addressed", "superseded"]);
    assertFlat(add.inputSchema);
    assertFlat(update.inputSchema);
  });
});

function assertFlat(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertFlat(item);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["oneOf", "anyOf", "allOf", "not"]) expect(record[key]).toBeUndefined();
  for (const item of Object.values(record)) assertFlat(item);
}

async function sendHuman(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}

async function sendAgent(desk: OpenedFolio, token: string, method: string, pathname: string, body: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function createProject(desk: OpenedFolio, auth: Auth, name: string, connectionId: string): Promise<string> {
  const res = await sendHuman(desk, auth, "POST", "/api/projects", { name, defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(res.status).toBe(201);
  return ((await res.json()) as { project: { id: string } }).project.id;
}

async function createTemplate(desk: OpenedFolio, auth: Auth): Promise<string> {
  const res = await sendHuman(desk, auth, "POST", "/api/templates", {
    name: "评论校验模板",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [{
      name: "实现", kind: "agent", position: 0, promptTemplate: "做完",
      modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      autoAdvance: true, isolateWorkspace: false,
    }],
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { template: { id: string } }).template.id;
}

async function createTask(desk: OpenedFolio, auth: Auth, projectId: string, title: string, templateId: string): Promise<string> {
  const res = await sendHuman(desk, auth, "POST", "/api/tasks", { projectId, title, description: "描述", acceptanceCriteria: "验收", templateId });
  expect(res.status).toBe(201);
  const taskId = ((await res.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function connect(desk: OpenedFolio, auth: Auth): Promise<string> {
  const created = await sendHuman(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await sendHuman(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function issueToken(desk: OpenedFolio, auth: Auth, name: string): Promise<string> {
  const res = await sendHuman(desk, auth, "POST", "/api/tokens", { name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: ToolDef[] };
  };
  return { status: response.status, body };
}
