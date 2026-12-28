import { afterEach, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { FOLIO_CONTEXT_RUN_HEADER, FOLIO_CONTEXT_TASK_HEADER } from "../shared/dto/common.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
type UnlinkReply = { isError: boolean; payload: unknown };

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    try { await desk.close(); } finally { await cleanup(desk.root); }
  }
});

async function fixture(maxConcurrency?: number) {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);

  async function api<T>(pathname: string, body?: object): Promise<T> {
    const response = await desk.app.request(`http://localhost/api${pathname}`, authed(auth, body === undefined
      ? { method: "GET" }
      : { method: "POST", body: JSON.stringify(body) }));
    expect(response.ok, `${pathname}: ${response.status}`).toBe(true);
    return response.json() as Promise<T>;
  }

  const connectionId = catalogConnectionFor(desk.store);
  await api(`/connections/${connectionId}/watch`, {});
  const { project } = await api<{ project: { id: string } }>("/projects", {
    name: "Unlink tests", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  if (maxConcurrency !== undefined) setProjectConcurrencyPool(desk.store, project.id, maxConcurrency);
  const { template } = await api<{ template: { id: string } }>("/templates", {
    name: "Work", catalogConnectionId: connectionId,
    stages: [{ kind: "agent", name: "Work", modelCandidates: [{ provider: "omp/viate/grok-4.7" }] }],
  });
  const { secret: writer } = await api<{ secret: string }>("/tokens", { name: "Link writer", permissions: ["tasks:write"] });

  async function task(title: string, staged = false) {
    const result = await api<{ task: { id: string } }>("/tasks", {
      title, projectId: project.id, ...(staged ? { templateId: template.id } : {}),
    });
    return result.task.id;
  }

  async function link(source: string, target: string, relation: "blocks" | "relates_to" | "parent_of" = "blocks") {
    const result = await api<{ link: { id: string } }>(`/tasks/${source}/links`, { targetTaskId: target, relation });
    return result.link.id;
  }

  async function rpc<T>(token: string, method: string, params: object, headers: Record<string, string> = {}) {
    const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-folio-language": "zh-CN", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result?: T; error?: unknown };
    expect(body.error).toBeUndefined();
    return body.result!;
  }

  async function unlink(args: object, token = writer, headers?: Record<string, string>): Promise<UnlinkReply> {
    const result = await rpc<{ isError?: boolean; content: Array<{ text: string }> }>(token, "tools/call", {
      name: "unlink_tasks", arguments: args,
    }, headers);
    return { isError: result.isError === true, payload: JSON.parse(result.content[0]!.text) as unknown };
  }

  return { desk, session, api, task, link, rpc, unlink, writer };
}

const deleted = { isError: false, payload: { ok: true } };

it("unlinks just the verified edge and only wakes after the last blocker is removed", async () => {
  const f = await fixture();
  const a = await f.task("Canceled prerequisite");
  const b = await f.task("Replacement prerequisite", true);
  const d = await f.task("Downstream", true);
  const unrelated = await f.task("Unrelated task");
  const oldBlock = await f.link(a, d);
  const newBlock = await f.link(b, d);
  const related = await f.link(a, d, "relates_to");
  const parent = await f.link(a, d, "parent_of");
  await f.api(`/tasks/${b}/start`, {});
  await f.api(`/tasks/${d}/start`, {});
  await f.api(`/tasks/${a}/close`, { reason: "Replaced, not delivered" });

  const inbox = () => f.api<{ items: Array<{ taskId: string; detail: string }> }>("/inbox");
  const linkIds = (taskId: string) => f.desk.store.tasks.listTaskLinks(taskId).map(({ id }) => id).sort();
  const task = (id: string) => f.desk.store.tasks.getTask(id);
  const assertBlocked = () => {
    expect(task(d)?.workflow_state).toBe("waiting_dependencies");
    expect(f.desk.store.runs.listStageRuns(d)).toEqual([]);
    expect(f.session.creates).toHaveLength(1); // Only B has launched.
  };
  const beforeInbox = await inbox();
  expect(beforeInbox.items).toContainEqual(expect.objectContaining({ taskId: d, detail: expect.stringContaining("Canceled prerequisite") }));
  assertBlocked();

  const { secret: reader } = await f.api<{ secret: string }>("/tokens", { name: "Link reader", permissions: ["tasks:read"] });
  const runId = task(b)!.current_run_id!;
  const runToken = bindRunToken(f.desk.store, runId);
  for (const [token, code] of [[reader, "insufficient_permission"], [runToken, "forbidden"]] as const) {
    const catalog = await f.rpc<{ tools: Array<{ name: string }> }>(token, "tools/list", {});
    expect(catalog.tools.map(({ name }) => name)).not.toContain("unlink_tasks");
    expect(await f.unlink({ taskId: b, linkId: newBlock }, token)).toMatchObject({ isError: true, payload: { status: 403, code } });
  }

  const headers = { [FOLIO_CONTEXT_TASK_HEADER]: b, [FOLIO_CONTEXT_RUN_HEADER]: runId };
  expect(await f.unlink({ linkId: newBlock }, f.writer, headers)).toMatchObject({
    isError: true, payload: { status: 400, code: "bad_field", message: "taskId cannot be omitted for unlink_tasks. Pass taskId explicitly." },
  });
  for (const key of ["taskId", "linkId"] as const) {
    for (const value of [undefined, "", "  ", null, 42]) {
      expect(await f.unlink({ taskId: b, linkId: newBlock, [key]: value }), `${key}=${String(value)}`)
        .toMatchObject({ isError: true, payload: { status: 400, code: "bad_field" } });
    }
  }

  const notFound = { isError: true, payload: { status: 404, code: "not_found" } };
  for (const args of [
    { taskId: "missing-task", linkId: oldBlock },
    { taskId: unrelated, linkId: oldBlock },
    { taskId: d, linkId: "missing-link" },
  ]) {
    expect(await f.unlink(args)).toMatchObject(notFound);
  }
  expect(linkIds(d)).toEqual([oldBlock, newBlock, related, parent].sort());
  expect(await inbox()).toEqual(beforeInbox);
  assertBlocked();

  expect(await f.unlink({ taskId: d, linkId: related })).toEqual(deleted);
  expect(linkIds(d)).toEqual([oldBlock, newBlock, parent].sort());
  assertBlocked();
  expect(await f.unlink({ taskId: a, linkId: parent })).toEqual(deleted);
  expect(linkIds(d)).toEqual([oldBlock, newBlock].sort());
  expect(await inbox()).toEqual(beforeInbox);
  assertBlocked();

  expect(await f.unlink({ taskId: d, linkId: oldBlock }, f.writer, headers)).toEqual(deleted);
  expect(linkIds(a)).toEqual([]);
  expect(linkIds(d)).toEqual([newBlock]);
  const remainingInbox = await inbox();
  expect(remainingInbox.items).not.toContainEqual(expect.objectContaining({ taskId: d, detail: expect.stringContaining("Canceled prerequisite") }));
  expect(await f.unlink({ taskId: d, linkId: oldBlock })).toMatchObject(notFound);
  expect(linkIds(d)).toEqual([newBlock]);
  expect(await inbox()).toEqual(remainingInbox);
  assertBlocked();

  const gate = Promise.withResolvers<void>();
  f.session.createGate = gate.promise;
  let reply: UnlinkReply | undefined;
  const deletion = f.unlink({ taskId: b, linkId: newBlock }).then((result) => { reply = result; });
  try {
    await expect.poll(() => reply).toEqual(deleted);
    expect(task(d)?.workflow_state).toBe("running");
    expect(f.desk.engine.isRunLaunching(task(d)!.current_run_id!)).toBe(true);
    expect(f.session.creates).toHaveLength(1);
  } finally {
    gate.resolve();
    f.session.createGate = null;
    await deletion;
  }
  await expect.poll(() => f.desk.store.runs.getStageRun(task(d)!.current_run_id!)?.paseo_agent_id).toBeTruthy();
  expect(f.session.creates).toHaveLength(2);
  expect(f.desk.store.runs.listStageRuns(d)).toHaveLength(1);
  expect(linkIds(a)).toEqual([]);
  expect(linkIds(b)).toEqual([]);
  expect(linkIds(d)).toEqual([]);
  expect(task(a)?.status).toBe("closed");
  expect(task(b)?.workflow_state).toBe("running");
});

it("queues the downstream when deleting the last blocker does not free a project slot", async () => {
  const f = await fixture(1);
  const source = await f.task("Prerequisite");
  const occupant = await f.task("Occupant", true);
  const target = await f.task("Downstream", true);
  const link = await f.link(source, target);
  await f.api(`/tasks/${occupant}/start`, {});
  await f.api(`/tasks/${target}/start`, {});
  expect(f.desk.store.tasks.getTask(target)?.workflow_state).toBe("waiting_dependencies");

  expect(await f.unlink({ taskId: source, linkId: link })).toEqual(deleted);
  expect(f.desk.store.tasks.listTaskLinks(target)).toEqual([]);
  expect(f.desk.store.tasks.getTask(target)?.workflow_state).toBe("waiting_slot");
  expect(f.desk.store.runs.listStageRuns(target)).toEqual([]);
  expect(f.session.creates).toHaveLength(1);

  await f.api(`/tasks/${occupant}/close`, { reason: "Release the slot", expectedRunId: f.desk.store.tasks.getTask(occupant)!.current_run_id });
  await expect.poll(() => f.desk.store.tasks.getTask(target)?.workflow_state).toBe("running");
  await expect.poll(() => f.session.creates).toHaveLength(2);
  expect(f.desk.store.runs.listStageRuns(target)).toHaveLength(1);
});
