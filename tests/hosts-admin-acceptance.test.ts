import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, cleanup, login } from "./helpers.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../shared/default-project.js";
import { TOKEN_PERMISSIONS } from "../shared/token-permissions.js";

type Auth = { cookie: string; csrf: string };
type RpcBody = {
  result?: {
    protocolVersion?: string;
    capabilities?: { tools?: unknown };
    serverInfo?: { name?: string; version?: string };
    tools?: Array<{ name?: string }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return await desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function rpc(desk: OpenedFolio, token: string, id: number, method: string, params: unknown): Promise<{ status: number; body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: response.status, body: await response.json() as RpcBody };
}

describe("hosts account acceptance", () => {
  it("issues a named administrator from an empty account and revokes only the selected token", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-hosts-accept-"));
    const desk = openFolio({ DESK_DATA_DIR: root });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, fixturePassphrase(desk.store));
    const issue = async (name: string) => {
      const response = await humanJson(desk, auth, "POST", "/api/tokens", { name });
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return await response.json() as { secret: string; token: { id: string; name: string; tokenPrefix: string; scope: string; canApproveHumanStages: boolean; createdAt: string; revokedAt: string | null } };
    };
    expect(await (await humanJson(desk, auth, "GET", "/api/tokens")).json()).toEqual({ tokens: [] });
    const a = await issue("  我的 MCP 客户端  ");
    const b = await issue("Claude Desktop");
    expect(a.secret).toMatch(/^desk_/);
    expect(a.secret).not.toBe(b.secret);
    expect(a.token).toEqual({
      id: expect.any(String),
      name: "我的 MCP 客户端",
      tokenPrefix: a.secret.slice(0, 12),
      scope: "admin",
      canApproveHumanStages: true,
      permissions: [...TOKEN_PERMISSIONS],
      createdAt: expect.any(String),
      expiresAt: null,
      revokedAt: null,
      status: "active",
    });
    expect(await (await humanJson(desk, auth, "GET", "/api/tokens")).json()).toEqual({ tokens: expect.arrayContaining([a.token, b.token]) });
    expect((await rpc(desk, a.secret, 1, "tools/list", {})).status).toBe(200);
    expect((await humanJson(desk, auth, "DELETE", `/api/tokens/${a.token.id}`)).status).toBe(200);
    expect((await rpc(desk, a.secret, 2, "tools/list", {})).status).toBe(401);
    expect((await rpc(desk, b.secret, 3, "tools/list", {})).status).toBe(200);
  });

  it("uses HTTP MCP and REST with a new token to complete a human stage under the token name", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-hosts-accept-"));
    const desk = openFolio({ DESK_DATA_DIR: root });
    opened.push({ root, close: desk.close });
    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const name = "我的 MCP 客户端";
    const issued = await humanJson(desk, auth, "POST", "/api/tokens", { name });
    expect(issued.status).toBe(201);
    const { secret } = await issued.json() as { secret: string };
    const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    const rest = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost/api/agent/v1${route}`, {
      method, headers, ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    let id = 0;
    const init = await rpc(desk, secret, ++id, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "integration-test", version: "1" },
    });
    expect(init).toMatchObject({ status: 200, body: { result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "folio" } } } });
    const notification = await rest("POST", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    const listed = await rpc(desk, secret, ++id, "tools/list", {});
    expect(listed.status).toBe(200);
    expect(listed.body.result?.tools?.map((tool) => tool.name).sort()).toEqual([
      "get_task_context", "get_task_comments", "get_stage_runs", "get_linked_task", "add_comment", "update_comment_status", "add_artifact", "add_evidence", "submit_review_brief", "get_review_brief", "deliver_stage", "wait_for_task_events", "spawn_child_tasks",
      "get_setup_context", "list_setup_history", "read_setup_history_session", "submit_setup_proposal",
      "get_dispatch_context", "dispatch_task",
      "subscribe_task", "list_task_subscriptions", "unsubscribe_task",
      "get_inbox", "list_projects", "create_project", "update_project", "list_templates", "create_template", "update_template",
      "get_scheduling_settings", "update_scheduling_settings",
      "get_timeout_settings", "update_timeout_settings",
      "delete_template",
      "list_tasks", "create_task", "update_task", "close_task", "start_workflow", "attach_session", "dispatch_from_session", "approve_stage", "reject_stage", "reset_reject_count",
      "patch_task_workflow",
      "link_tasks", "unlink_tasks", "list_connections", "ingest_external_event", "list_external_events", "list_schedules", "preview_task_template_migration", "migrate_task_template", "create_setup_task",
      "get_model_switch_config", "update_model_switch_config", "test_model_switch", "list_model_switch_events", "list_task_events", "cancel_stage_wait",
      "get_dispatch_config", "update_dispatch_config",
      "list_task_types", "create_task_type", "update_task_type",
      "get_project_metrics",
      "list_roles", "get_role", "create_role", "update_role", "delete_role",
      "list_prompt_templates", "get_prompt_template", "create_prompt_template", "update_prompt_template", "delete_prompt_template",
    ].sort());
    const call = async <T>(tool: string, args: Record<string, unknown> = {}) => {
      const { status, body } = await rpc(desk, secret, ++id, "tools/call", { name: tool, arguments: args });
      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError, body.result?.content?.[0]?.text).toBeUndefined();
      return JSON.parse(body.result?.content?.[0]?.text ?? "") as T;
    };
    expect(await call("list_projects")).toEqual({
      projects: [expect.objectContaining({ id: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME, isDefault: true })],
    });
    const { project } = await call<{ project: { id: string } }>("create_project", { name: "HTTP MCP" });
    const templateResponse = await rest("POST", "/templates", { name: "人工验收", stages: [{ name: "人工", kind: "human_only", autoAdvance: true }] });
    expect(templateResponse.status).toBe(201);
    const { template } = await templateResponse.json() as { template: { id: string } };
    const { task } = await call<{ task: { id: string } }>("create_task", { projectId: project.id, templateId: template.id, title: "验证代审" });
    expect(task).toMatchObject({ ownerName: name, ownerType: "human", ownerAgentKey: null });
    expect(await call("update_task", { taskId: task.id, ownerName: "自由文本" })).toMatchObject({ task: { ownerName: "自由文本", ownerType: "human", ownerAgentKey: null } });
    const started = await call<{ task: { currentStageId: string; currentRunId: string; workflowState: string } }>("start_workflow", { taskId: task.id });
    expect(started.task.workflowState).toBe("waiting_human");
    const comment = await rest("POST", `/tasks/${task.id}/comments`, { body: "验收记录", role: "human" });
    expect(comment.status).toBe(201);
    expect(await comment.json()).toMatchObject({ comment: { actorName: name, actorType: "agent" } });
    expect((await rest("POST", `/tasks/${task.id}/reject`, { reason: "不能冒充阶段令牌" })).status).toBe(403);
    expect(await call("approve_stage", {
      taskId: task.id, stageId: started.task.currentStageId, expectedRunId: started.task.currentRunId, summary: "代过人工阶段",
    })).toMatchObject({ task: { status: "done", workflowState: "completed" } });
    const context = await call("get_task_context", { taskId: task.id });
    expect(context).toMatchObject({
      comments: [expect.objectContaining({ actorName: name, actorType: "agent" })],
      runs: [expect.objectContaining({ deliveredBy: name, deliverySummary: "代过人工阶段" })],
    });
    expect(desk.store.collaboration.listActivity(task.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "created", actor_name: name }),
      expect.objectContaining({ kind: "updated", actor_name: name }),
      expect.objectContaining({ kind: "accepted", actor_name: name }),
    ]));

    const plain = await call<{ task: { id: string } }>("create_task", { projectId: project.id, title: "无流程" });
    const deniedDone = await rest("POST", `/tasks/${plain.task.id}/done`, { role: "human" });
    expect(deniedDone.status).toBe(403);
    expect(await deniedDone.json()).toMatchObject({ error: { code: "human_accept_required" } });
    // Admin REST /accept respects state guards and keeps real agent attribution (never trusting body.role)
    const prematureAccept = await rest("POST", `/tasks/${plain.task.id}/accept`, { role: "human" });
    expect(prematureAccept.status).toBe(409);
    await call("update_task", { taskId: plain.task.id, status: "awaiting_review" });
    const acceptedPlain = await rest("POST", `/tasks/${plain.task.id}/accept`, { role: "human", summary: "管理端确认验收" });
    expect(acceptedPlain.status).toBe(200);
    expect(await acceptedPlain.json()).toMatchObject({ task: { status: "done" } });
    expect(desk.store.collaboration.listActivity(plain.task.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "accepted", actor_type: "agent", actor_name: name }),
    ]));
    for (const [method, route] of [["GET", "/api/tokens"], ["POST", "/api/tokens"], ["DELETE", "/api/tokens/nonexistent"], ["GET", "/api/auth/me"]]) {
      const denied = await desk.app.request(`http://localhost${route}`, { method, headers: { ...headers, origin: "http://localhost" } });
      expect(denied.status).toBe(401);
      const body = await denied.text();
      expect(body).not.toContain(secret);
      expect(body).not.toContain(passphrase);
    }
  });

  it("rejects invalid names and unsupported permission flags in both languages", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-hosts-accept-"));
    const desk = openFolio({ DESK_DATA_DIR: root });
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, fixturePassphrase(desk.store));
    for (const [input, code] of [
      [{}, "bad_field"], [{ name: false }, "bad_field"], [{ name: "  " }, "bad_field"], [{ name: "x".repeat(41) }, "bad_field"],
      [{ name: "旧档", scope: "task_worker" }, "bad_scope"], [{ name: "未知档", scope: "root" }, "bad_scope"],
      [{ name: "降权", canApproveHumanStages: false }, "bad_field"], [{ name: "无效", canApproveHumanStages: "yes" }, "bad_field"],
    ] as const) {
      const response = await desk.app.request("http://localhost/api/tokens", authed(auth, {
        method: "POST", headers: { "x-folio-language": "en" }, body: JSON.stringify(input),
      }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code, translations: {
        "zh-CN": { message: expect.stringMatching(/\p{Script=Han}/u) },
        en: { message: expect.stringMatching(/^[^\p{Script=Han}]+$/u) },
      } } });
    }
    expect(await (await humanJson(desk, auth, "GET", "/api/tokens")).json()).toEqual({ tokens: [] });
    const compatible = await humanJson(desk, auth, "POST", "/api/tokens", { name: "旧脚本", agentKey: "obsolete", scope: "admin", canApproveHumanStages: true });
    expect(compatible.status).toBe(201);
    expect(await compatible.json()).toMatchObject({ token: { name: "旧脚本", scope: "admin", canApproveHumanStages: true } });
  });

});