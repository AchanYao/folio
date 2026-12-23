import { afterEach, expect, it } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: (OpenedFolio & { root: string })[] = [];
const owner = { kind: "human", name: "Owner" } as const;
const body = "Please rerun the regression.";

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup() {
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
    name: "Review", catalogConnectionId: connectionId,
    stages: [
      { kind: "agent", name: "Review", provider: "codex/gpt", autoAdvance: true },
      { kind: "agent", name: "Verify", provider: "codex/gpt", autoAdvance: true },
    ],
  })).json();
  const { task } = await (await request("POST", "/api/tasks", { projectId: project.id, title: "Changes", templateId: template.id })).json();
  const id = task.id as string;
  bindTaskSnapshot(store, id, template.id);
  await engine.startWorkflow(id, owner);
  const commentPath = `/api/tasks/${id}/comments`;
  const stageId = store.workflow.listTaskStages(id)[0]!.id;
  const post = async (data: Record<string, unknown>): Promise<CommentDto> => {
    const response = await request("POST", commentPath, { ...data, notifyStageIds: [stageId] });
    expect(response.status).toBe(201);
    const created = (await response.json()).comment as CommentDto;
    expect(created.notifications).toMatchObject([{ stageId, status: "pending", phase: "checking" }]);
    await bridge.drain();
    return created;
  };
  return { ...desk, id, request, connectionId, commentPath, stageId, post };
}

it("formats a plain note without an Action line and a question with open status and resolve guidance", async () => {
  const f = await setup();
  const note = await f.post({ body });
  expect(note.kind).toBe("note");
  expect(note.status).toBeNull();
  expect(f.session.sends).toHaveLength(1);
  const noteText = f.session.sends[0]!.text;
  expect(noteText.startsWith(`Folio comment #C${note.seq} (${note.id})\n`)).toBe(true);
  expect(noteText).toContain(`Task: Changes (${f.id})`);
  expect(noteText).toContain("Stages: #1 Review");
  expect(noteText).toContain("Kind: note\n");
  expect(noteText).toContain("Comment by: User");
  expect(noteText).not.toContain("Action:");
  expect(noteText.endsWith(`\n\n${body}`)).toBe(true);

  const question = await f.post({ body, kind: "question" });
  expect(question.status).toBe("open");
  expect(f.session.sends).toHaveLength(2);
  const questionText = f.session.sends[1]!.text;
  expect(questionText.startsWith(`Folio comment #C${question.seq} (${question.id})\n`)).toBe(true);
  expect(questionText).toContain("Kind: question (open)\n");
  expect(questionText).toContain("Action:");
  expect(questionText).toContain("using add_comment resolves or update_comment_status");
  expect(questionText.endsWith(`\n\n${body}`)).toBe(true);
});

it("includes parent and target item references on follow-up comments", async () => {
  const f = await setup();
  const parent = await f.post({ body: "Parent note" });
  const follow = await f.post({ body: "Follow up", kind: "question", parentCommentId: parent.id });
  expect(f.session.sends[1]!.text).toContain(`Follows: #C${parent.seq} (${parent.id})`);
  expect(follow.parentCommentId).toBe(parent.id);

  const itemParent = await f.post({ body: "Parent with item", items: [{ text: "x" }] });
  const itemId = itemParent.items![0]!.id;
  const itemFollow = await f.post({ body: "Follow item", kind: "question", parentCommentId: itemParent.id, targetItemId: itemId });
  const itemText = f.session.sends[3]!.text;
  expect(itemText).toContain(`Follows: #C${itemParent.seq}.${itemId} (${itemParent.id})`);
  expect(itemFollow.targetItemId).toBe(itemId);
});

it("uses concise action wording without leaked internals when MCP injection is off", async () => {
  const f = await setup();
  f.store.connections.updateConnection(f.connectionId, { inject_folio_mcp: 0, updated_at: new Date().toISOString() });
  const comment = await f.post({ body, kind: "question" });
  const text = f.session.sends[0]!.text;
  expect(text).toContain(`Action: Once addressed, reply and resolve #C${comment.seq} (${comment.id}) in Folio.`);
  expect(text).not.toMatch(/MCP folio|\/api\/agent\/v1\/|deliver_stage|reject_stage|update_task|get_task_comments|get_stage_runs|add_evidence|FOLIO_TOKEN|FOLIO_BASE_URL|FOLIO_STAGE_RUN_ID|stageRunId|folio_run_|desk_|mcpServers|toolPolicy|\/api\/tokens|\/api\/auth\/login|mcp-cli|add_comment|update_comment_status|pre-authorized|\p{Script=Han}/iu);

  f.store.connections.updateConnection(f.connectionId, { inject_folio_mcp: 1, updated_at: new Date().toISOString() });
  await f.post({ body, kind: "question" });
  expect(f.session.sends[1]!.text).toContain("using add_comment resolves or update_comment_status");
});

it("omits the Action line once the comment and all its items are addressed", async () => {
  const f = await setup();
  await f.post({ body, kind: "question", status: "addressed" });
  const addressedText = f.session.sends[0]!.text;
  expect(addressedText).toContain("Kind: question (addressed)\n");
  expect(addressedText).not.toContain("Action:");

  await f.post({ body, kind: "note", items: [{ text: "x", status: "addressed" }] });
  const itemsText = f.session.sends[1]!.text;
  expect(itemsText).toContain("Kind: note\n");
  expect(itemsText).not.toContain("Action:");
});

it("keeps the locked add_comment description and guides summary, kind, and items", async () => {
  const f = await setup();
  const tokenResponse = await f.request("POST", "/api/tokens", { name: "copy review" });
  expect(tokenResponse.status).toBe(201);
  const token = (await tokenResponse.json()).secret as string;
  const response = await f.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as {
    result?: { tools?: Array<{ name: string; description?: string; inputSchema: { properties?: Record<string, { description?: string }> } }> };
  };
  const tool = body.result?.tools?.find((item) => item.name === "add_comment");
  if (!tool) throw new Error("missing add_comment tool");
  expect(tool.description).toBe("Append a comment to a task. Use this for code references, log evidence, technical designs, and implementation details.");
  expect(tool.inputSchema.properties?.summary?.description).toEqual(expect.stringContaining("trade-off"));
  expect(tool.inputSchema.properties?.summary?.description).toEqual(expect.stringContaining("risk"));
  expect(tool.inputSchema.properties?.summary?.description).toEqual(expect.stringContaining("heading"));
  expect(tool.inputSchema.properties?.kind?.description).toEqual(expect.stringContaining("meaning"));
  expect(tool.inputSchema.properties?.items?.description).toEqual(expect.stringContaining("individual points"));
});