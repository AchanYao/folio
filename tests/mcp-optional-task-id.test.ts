import { afterEach, describe, expect, it } from "vitest";
import { authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("mcp optional taskId boundaries", () => {
  it("keeps taskId required on single-task admin tools while run tokens may omit it", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    const project = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "边界", defaultConnectionId: connectionId, defaultCwd: "/work/app" }),
    }));
    expect(project.status).toBe(201);
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const template = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "人工",
        stages: [{ name: "看", kind: "human_only", position: 0, promptTemplate: "看一眼", autoAdvance: false }],
      }),
    }));
    expect(template.status).toBe(201);
    const templateId = ((await template.json()) as { template: { id: string } }).template.id;
    const task = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId, title: "单任务", templateId }),
    }));
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    bindTaskSnapshot(desk.store, taskId, templateId);
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id;
    if (!runId) throw new Error("missing run");
    const runToken = bindRunToken(desk.store, runId);

    const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "管理" }),
    }));
    expect(tokenRes.status).toBe(201);
    const adminToken = ((await tokenRes.json()) as { secret: string }).secret;

    const call = async (token: string, id: number, name: string, args: Record<string, unknown>) => {
      const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    };

    for (const toolName of ["get_task_context", "get_task_comments"]) {
      const missing = await call(adminToken, 1, toolName, {});
      expect(missing.result.isError).toBe(true);
      expect(JSON.parse(missing.result.content[0]!.text)).toMatchObject({
        status: 400,
        code: "bad_field",
        message: "taskId cannot be empty.",
      });
    }

    const runContext = await call(runToken, 2, "get_task_context", {});
    expect(runContext.result.isError).toBeUndefined();
    expect((JSON.parse(runContext.result.content[0]!.text) as { task: { id: string } }).task.id).toBe(taskId);
  });
});
