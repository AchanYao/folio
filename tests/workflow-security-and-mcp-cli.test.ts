import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type OpenedFolio, openFolio } from "../server/open.js";
import { runtimeAgentConfig } from "../server/paseo/official.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, withStoredRpcVersion, withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import { handleStdioMessage } from "../cli/mcp.js";
import type { ToolEnv } from "../cli/mcp-tools.js";

describe("workflow security and mcp cli", () => {
  describe("bare providers and connection password redaction", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("rejects a bare provider supplied through the compatibility field", async () => {
      const session = new FakeSession();
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const bare = await json(desk, auth, "POST", "/api/templates", {
        name: "裸模型",
        stages: [{ name: "开发", kind: "agent", position: 0, provider: "grok" }],
      });
      expect(bare.status).toBe(400);
      expect((await bare.json()).error.message).toContain("provider/model");
    });
    it("redacts a plain connection password from snapshots, activity, and run errors", async () => {
      const secret = "my-plain-secret-9981";
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const created = await json(desk, auth, "POST", "/api/connections", {
        name: "本机",
        url: "ws://127.0.0.1:6767/ws",
        password: secret,
      });
      expect(created.status).toBe(201);
      const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
      expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
      const project = await makeProject(desk, auth, "脱敏", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "不要泄密", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const agent = session.agents[0];
      if (!agent) throw new Error("missing agent");
      agent.lastError = `upstream failed ${secret}`;
      agent.pendingPermissions = [{ id: "perm_secret", name: "shell", kind: "exec", title: `allow ${secret} now`, description: `because ${secret}` }];
      agent.status = "running";
      agent.updatedAt = "2026-11-25T00:00:01.000Z";
      session.emitAgents();
      await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
      agent.pendingPermissions = [];
      agent.status = "error";
      agent.lastError = `still ${secret}`;
      agent.updatedAt = "2026-11-25T00:00:02.000Z";
      session.emitAgents();
      await until(async () => (await load(desk, auth, taskId)).runs[0]?.status === "awaiting_delivery");
      const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
      expect(listed.status).toBe(200);
      const observations = desk.store.db.prepare("SELECT payload_json FROM agent_observations").all();
      const activity = desk.store.db.prepare("SELECT body FROM activity").all();
      const runs = desk.store.db.prepare("SELECT error FROM stage_runs").all() as Array<{ error: string | null }>;
      const packed = JSON.stringify({ connections: await listed.json(), observations, activity, runs });
      expect(packed).not.toContain(secret);
      expect(packed).toContain("[REDACTED]");
      const runError = runs.find((row) => row.error);
      expect(runError?.error).toContain("[REDACTED]");
    });

    async function boot(session: FakeSession, now?: () => Date): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        defaultConnectionId: connectionId,
        defaultCwd: "/work/app"
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        description: "说明",
        acceptanceCriteria: "人能验收",
        templateId,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
      const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        task: { status: string; workflowState: string };
        stages: Array<{ id: string; status: string }>;
        runs: Array<{ id: string; status: string; kind?: string; candidateIndex: number }>;
      }>;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
    }

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  });

  describe("secret redaction and stdio tool scope", () => {
    const SECRET = "my-plain-secret-9981";

    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("redacts a known connection secret from 429 fallback history, prompts, activity, and catalog errors", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, SECRET);
      const project = await makeProject(desk, auth, "脱敏", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/model-a", "omp/model-b"])]);
      const taskId = await makeTask(desk, auth, project, "限流", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      session.releaseWait({ status: "error", error: `429 rate limit ${SECRET}`, lastMessage: `尾输出 ${SECRET}` });
      await until(() => (desk.store.runs.listStageRuns(taskId)[0]?.candidate_index ?? 0) >= 1);
      const run = desk.store.runs.listStageRuns(taskId)[0];
      const detail = await load(desk, auth, taskId);
      const activity = desk.store.collaboration.listActivity(taskId).map((row) => row.body).join("\n");
      const continuation = session.sends.map((item) => item.text).join("\n");
      const spawned = session.creates.map((item) => item.options.prompt).join("\n");
      expect(run?.fallback_history_json ?? "").not.toContain(SECRET);
      expect(run?.last_message ?? "").not.toContain(SECRET);
      expect(JSON.stringify(detail.runs)).not.toContain(SECRET);
      expect(activity).not.toContain(SECRET);
      expect(`${continuation}\n${spawned}`).not.toContain(SECRET);
      expect(continuation.length + spawned.length).toBeGreaterThan(0);
      session.catalog = {
        providers: [{
          id: "omp",
          label: "omp",
          enabled: false,
          status: `unavailable ${SECRET}`,
          error: SECRET,
          message: `provider ${SECRET}`,
          modes: [],
          models: [],
        }],
        workspaces: [],
      };
      const catalog = await json(desk, auth, "GET", `/api/connections/${connectionId}/catalog`, {});
      expect(catalog.status).toBe(200);
      const body = await catalog.json() as { providers: Array<{ status: string; error?: string; message?: string }> };
      expect(JSON.stringify(body)).not.toContain(SECRET);
      expect(body.providers[0]?.error).toBe("[REDACTED]");
    });
    it("serves scoped stdio tools and a machine-readable template schema", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, null);
      const project = await makeProject(desk, auth, "stdio", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "阶段令牌", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const minted = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
      const admin = ((await minted.json()) as { secret: string }).secret;
      const listed = await mcp(desk, admin, "tools/list", {});
      const tools = ((listed.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools);
      const updateTemplate = tools.find((tool) => tool.name === "update_template");
      const updateProject = tools.find((tool) => tool.name === "update_project");
      const approve = tools.find((tool) => tool.name === "approve_stage");
      const reject = tools.find((tool) => tool.name === "reject_stage");
      const createTemplate = tools.find((tool) => tool.name === "create_template");
      expect(JSON.stringify(updateTemplate?.inputSchema)).toContain("templateId");
      expect(JSON.stringify(updateTemplate?.inputSchema)).not.toMatch(/anyOf|oneOf/);
      expect(JSON.stringify(updateProject?.inputSchema)).not.toMatch(/anyOf|oneOf/);
      expect(tools.some((tool) => tool.name === "upload_attachment")).toBe(false);
      expect(approve?.inputSchema.properties).toMatchObject({ expectedRunId: expect.anything() });
      expect(reject?.inputSchema.properties).toMatchObject({ expectedRunId: expect.anything() });
      const stageSchema = JSON.stringify((createTemplate?.inputSchema.properties as { stages?: unknown }).stages);
      expect(stageSchema).toContain("connectionId");
      expect(stageSchema).toContain("cwd");
      expect(stageSchema).toContain("modelCandidates");
      expect(stageSchema).toContain("thinkingOptionId");
      const renamed = await mcp(desk, admin, "tools/call", {
        name: "update_template",
        arguments: { templateId, name: "改过的模板" },
      });
      expect(renamed.result && (renamed.result as { isError?: boolean }).isError).not.toBe(true);
      expect(JSON.stringify(renamed.result)).toContain("改过的模板");

      const server = serve({ fetch: desk.app.fetch, hostname: "127.0.0.1", port: 0 });
      try {
        if (!server.listening) await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing port");
        const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
          cwd: process.cwd(),
          env: childEnv({
            FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`,
            FOLIO_TOKEN: runToken,
            DESK_URL: "http://127.0.0.1:1",
            DESK_TOKEN: "unused",
          }),
          stdio: ["pipe", "pipe", "pipe"],
        });
        const lines = createInterface({ input: live.stdout });
        try {
          let id = 0;
          const call = async (method: string, params?: unknown) => {
            const pending = once(lines, "line");
            live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: method === "notifications/initialized" ? undefined : ++id, method, params })}\n`);
            if (method === "notifications/initialized") return null;
            return JSON.parse(String((await pending)[0])) as {
              result?: { tools?: Array<{ name: string; inputSchema?: { required?: string[] } }>; isError?: boolean; content?: Array<{ text?: string }> };
            };
          };
          expect((await call("initialize", { protocolVersion: "2025-03-26" }))?.result).toBeTruthy();
          await call("notifications/initialized");
          const advertised = (await call("tools/list"))?.result?.tools ?? [];
          expect(advertised.map((tool) => tool.name)).not.toContain("submit_for_review");
          expect(advertised.find((tool) => tool.name === "add_artifact")?.inputSchema?.required ?? []).not.toContain("taskId");
          const artifact = await call("tools/call", { name: "add_artifact", arguments: { label: "stdio artifact", href: "https://example.test/artifact" } });
          expect(artifact?.result?.isError).not.toBe(true);
        } finally {
          lines.close();

          live.kill();
        }
      } finally {
        server.close();
      }
    });

    async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2final-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, password: string | null): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", {
        name: "本机",
        url: "ws://127.0.0.1:6767/ws",
        ...(password ? { password } : {}),
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { connection: { id: string } }).connection.id;
      expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
      return id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {})
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        ...(templateId ? { templateId } : {}),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
      const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
      expect(response.status).toBe(200);
      return response.json() as Promise<{
        task: { status: string; workflowState: string };
        runs: Array<{ id: string; fallbackHistory: unknown; lastMessage: string | null }>;
      }>;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      const payload = method === "GET" ? undefined : withStoredVersion(desk.store, method, pathname, body);
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify(payload) }),
      })));
    }

    async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
      const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
      });
      return response.json() as Promise<{ result?: { isError?: boolean; tools?: unknown; content?: Array<{ text?: string }> } }>;
    }

    async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
      const deadline = Date.now() + 4000;
      while (!(await ready())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  });

  describe("Paseo title length and bare providers", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("truncates the Paseo title onto the installed create schema and rejects a bare provider", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "标题", connectionId, 0);
      const stageName = "阶段名".repeat(20);
      const templateId = await makeTemplate(desk, auth, [stage(stageName, "agent", 0, ["omp/viate/grok-4.7"])]);
      const title = `标题${"🚀".repeat(70)}`;
      const taskId = await makeTask(desk, auth, project, title, templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const options = session.creates[0]?.options;
      expect(options?.title.length ?? 999).toBeLessThanOrEqual(180);
      expect(options?.title).not.toMatch(/[\uD800-\uDBFF]$/);
      const slash = (options?.provider ?? "").indexOf("/");
      const parsed = CreateAgentRequestMessageSchema.safeParse({
        type: "create_agent_request",
        requestId: "req_folio_contract",
        idempotencyKey: options?.idempotencyKey,
        initialPrompt: options?.prompt,
        env: options?.env,
        config: {
          provider: options?.provider.slice(0, slash),
          model: options?.provider.slice(slash + 1),
          cwd: options?.cwd,
          title: options?.title,
          mcpServers: options?.mcpServers,
          toolPolicy: options?.toolPolicy,
        },
      });
      expect(parsed.success).toBe(true);
      const tooBig = CreateAgentRequestMessageSchema.safeParse({
        type: "create_agent_request",
        requestId: "req_folio_too_big",
        config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", title: "x".repeat(258) },
      });
      expect(tooBig.success).toBe(false);
      expect(runtimeAgentConfig({ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null })).toEqual({ modelId: "viate/grok-4.7" });
      const bare = await json(desk, auth, "POST", "/api/templates", {
        name: "坏模型",
        stages: [stage("开发", "agent", 0, ["grok"])],
      });
      expect(bare.status).toBe(400);
      const dup = await json(desk, auth, "POST", "/api/templates", {
        name: "重复模型",
        stages: [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/viate/grok-4.7"])],
      });
      expect(dup.status).toBe(400);
    });

    async function boot(session: FakeSession, now?: () => Date): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2fix-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
      expect(created.status).toBe(201);
      const body = (await created.json()) as { connection: { id: string } };
      expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
      return body.connection.id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        defaultConnectionId: connectionId,
        defaultCwd: "/work/app"
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", {
        projectId,
        title,
        description: "说明",
        acceptanceCriteria: "人能验收",
        templateId,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
    }
  });

  describe("mcp discovery, desk fallback, and committed writes", () => {
    const opened: Array<{ root: string; close: () => Promise<void> }> = [];

    afterEach(async () => {
      while (opened.length) {
        const item = opened.pop();
        if (!item) break;
        await item.close();
        await cleanup(item.root);
      }
    });

    it("calls stage tools without tools/list and does not fall back when discovery returns 503", async () => {
      const down: ToolEnv = {
        base: "http://folio.test",
        token: "folio_run_down",
        fetchImpl: async () => new Response("unavailable", { status: 503 }),
      };
      let listed: string | null = null;
      await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }), (payload) => {
        listed = payload;
      }, down);
      expect(listed ?? "").not.toContain("submit_for_review");
      expect(listed ?? "").not.toContain("taskId");
      expect(JSON.parse(listed ?? "{}")).toMatchObject({ error: { code: -32000 } });

      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "stdio", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "直接调用", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      let failList = false;
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          if (failList && request.method === "POST" && new URL(request.url).pathname === "/api/agent/v1/mcp") {
            const message = await request.clone().json() as { method?: string };
            if (message.method === "tools/list") return new Response("unavailable", { status: 503 });
          }
          return desk.app.fetch(request);
        },
      });
      try {
        if (!server.listening) await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing port");
        const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
          cwd: process.cwd(),
          env: childEnv({
            FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`,
            FOLIO_TOKEN: runToken,
            DESK_URL: "http://127.0.0.1:1",
            DESK_TOKEN: "unused",
          }),
          stdio: ["pipe", "pipe", "pipe"],
        });
        const lines = createInterface({ input: live.stdout });
        try {
          let id = 0;
          const call = async (method: string, params?: unknown) => {
            const pending = once(lines, "line");
            live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: method === "notifications/initialized" ? undefined : ++id, method, params })}\n`);
            if (method === "notifications/initialized") return null;
            return JSON.parse(String((await pending)[0])) as {
              error?: { message?: string };
              result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> };
            };
          };
          expect((await call("initialize", { protocolVersion: "2025-03-26" }))?.result).toBeTruthy();
          await call("notifications/initialized");
          const artifact = await call("tools/call", { name: "add_artifact", arguments: { label: "direct", href: "https://example.test/direct" } });
          const context = await call("tools/call", { name: "get_task_context", arguments: {} });
          expect(artifact?.result?.isError).not.toBe(true);
          expect(artifact?.result?.content?.[0]?.text ?? "").toContain("direct");
          expect(context?.result?.isError).not.toBe(true);
          expect(context?.result?.content?.[0]?.text ?? "").toContain(taskId);
          failList = true;
          const failed = await call("tools/list");
          expect(JSON.stringify(failed)).not.toContain("submit_for_review");
          expect(failed?.error?.message ?? failed?.result?.content?.[0]?.text ?? "").toContain("temporarily unavailable");
          expect(failed?.result?.tools).toBeUndefined();
        } finally {
          lines.close();

          live.kill();
        }
      } finally {
        server.close();
      }
    });
    it("falls desk artifact tools back to REST when MCP is down and keeps run tokens on MCP", async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth);
      const project = await makeProject(desk, auth, "降级", connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
      const taskId = await makeTask(desk, auth, project, "阶段令牌", templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
      const minted = await json(desk, auth, "POST", "/api/tokens", { name: "工人" });
      expect(minted.status).toBe(201);
      const deskToken = ((await minted.json()) as { secret: string }).secret;
      expect(deskToken.startsWith("desk_")).toBe(true);
      const owned = await makeTask(desk, auth, project, "工人的任务", null);
      const server = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          if (new URL(request.url).pathname === "/api/agent/v1/mcp") return new Response("not found", { status: 404 });
          return desk.app.fetch(request);
        },
      });
      try {
        if (!server.listening) await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing port");
        const base = `http://127.0.0.1:${address.port}`;
        const talk = async (token: string, calls: Array<{ method: string; params?: unknown }>) => {
          const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
            cwd: process.cwd(),
            env: childEnv({
              FOLIO_BASE_URL: base,
              FOLIO_TOKEN: token,
              DESK_URL: "http://127.0.0.1:1",
              DESK_TOKEN: "unused",
            }),
            stdio: ["pipe", "pipe", "pipe"],
          });
          const lines = createInterface({ input: live.stdout });
          try {
            let id = 0;
            const sent: Array<{ error?: { message?: string }; result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string }> } }> = [];
            for (const item of calls) {
              const pending = once(lines, "line");
              live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: item.method === "notifications/initialized" ? undefined : ++id, method: item.method, params: item.params })}\n`);
              if (item.method === "notifications/initialized") continue;
              sent.push(JSON.parse(String((await pending)[0])) as (typeof sent)[number]);
            }
            return sent;
          } finally {
            lines.close();

            live.kill();
          }
        };
        const deskCalls = await talk(deskToken, [
          { method: "initialize", params: { protocolVersion: "2025-03-26" } },
          { method: "notifications/initialized" },
          { method: "tools/list" },
          { method: "tools/call", params: { name: "add_artifact", arguments: { taskId: owned, label: "降级产物", href: "https://example.test/fallback" } } },
        ]);
        const listed = deskCalls[1]?.result?.tools?.map((tool) => tool.name) ?? [];
        expect(listed).toEqual(["list_my_tasks", "post_progress", "add_artifact", "submit_for_review"]);
        expect(deskCalls[2]?.result?.isError).not.toBe(true);
        expect(desk.store.collaboration.listArtifacts(owned).some((row) => row.label === "降级产物")).toBe(true);
        const runCalls = await talk(runToken, [
          { method: "initialize", params: { protocolVersion: "2025-03-26" } },
          { method: "notifications/initialized" },
          { method: "tools/list" },
          { method: "tools/call", params: { name: "add_artifact", arguments: { label: "不该降级", href: "https://example.test/run" } } },
        ]);
        expect(JSON.stringify(runCalls[1])).not.toContain("submit_for_review");
        expect(runCalls[1]?.error?.message ?? "").toContain("temporarily unavailable");
        expect(runCalls[1]?.result?.tools).toBeUndefined();
        expect(runCalls[2]?.result?.isError).toBe(true);
        expect(desk.store.collaboration.listArtifacts(taskId).some((row) => row.label === "不该降级")).toBe(false);
      } finally {
        server.close();
      }
    });

    const mcpPath = "/api/agent/v1/mcp";
    const artifactCases: Array<{
      name: string;
      status: number;
      body?: Record<string, unknown>;
      scope?: "run" | "watch";
      omitTaskId?: boolean;
      knownLegacy?: boolean;
      error?: string;
    }> = [
      { name: "an HTTP 404 text response", status: 404 },
      { name: "an HTTP 501 ordinary JSON error", status: 501, body: { error: { code: "not_implemented", message: "Not implemented." } } },
      { name: "a known legacy catalog", status: 405, knownLegacy: true },
      { name: "a known legacy catalog without taskId", status: 405, knownLegacy: true, omitTaskId: true, error: "Incomplete arguments." },
      { name: "an HTTP 404 without taskId", status: 404, omitTaskId: true, error: "HTTP 404" },
      { name: "an HTTP 501 without taskId", status: 501, omitTaskId: true, error: "HTTP 501" },
      ...[401, 403, 405, 500, 503].map((status) => ({ name: `an HTTP ${status}`, status, error: `HTTP ${status}` })),
      { name: "a network error", status: 0, error: "Network unavailable." },
      { name: "an RPC -32601 error", status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found." } }, error: "Method not found." },
      {
        name: "an MCP tool error with inner 404",
        status: 200,
        body: { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: '{"status":404,"code":"not_found"}' }] } },
        error: '{"status":404,"code":"not_found"}',
      },
      { name: "an HTTP 404 with a run token", status: 404, scope: "run", error: "HTTP 404" },
      { name: "an HTTP 501 with a run token", status: 501, scope: "run", error: "HTTP 501" },
      { name: "an HTTP 404 with a watch token", status: 404, scope: "watch", error: "HTTP 404" },
      { name: "an HTTP 501 with a watch token", status: 501, scope: "watch", error: "HTTP 501" },
    ];

    it.each(artifactCases)("keeps add_artifact routing and write counts for $name", async (testCase) => {
      const desk = await boot(new FakeSession());
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "产物路由", null, 0);
      const taskId = await makeTask(desk, auth, project, testCase.name, null);
      let token: string;
      if (testCase.scope) {
        token = `folio_${testCase.scope}_artifact_route`;
      } else {
        const minted = await json(desk, auth, "POST", "/api/tokens", { name: "产物令牌" });
        expect(minted.status).toBe(201);
        token = requiredString(await minted.json(), "secret");
      }
      const label = "Baseline artifact";
      const href = "https://example.test/artifact";
      const restPath = `/api/agent/v1/tasks/${taskId}/artifacts`;
      const requests: Array<{ method: string; path: string; rpc: unknown; attribution: Array<string | null> }> = [];
      const env: ToolEnv = {
        base: "http://localhost",
        token,
        stageTaskId: "tsk_caller",
        stageRunId: "run_caller",
        sourceAgentId: "agt_caller",
        warn: () => {},
        fetchImpl: async (input, init) => {
          const request = new Request(input, init);
          const route = new URL(request.url).pathname;
          const rpc = route === mcpPath ? objectField(await request.clone().json(), "method") : null;
          requests.push({
            method: request.method,
            path: route,
            rpc,
            attribution: ["x-folio-task-id", "x-folio-stage-run-id", "x-folio-source-agent-id"].map((header) => request.headers.get(header)),
          });
          if (route !== mcpPath) return desk.app.fetch(request);
          if (testCase.status === 0) throw new Error("Network unavailable.");
          return testCase.body
            ? Response.json(testCase.body, { status: testCase.status })
            : new Response("MCP unavailable.", { status: testCase.status });
        },
      };

      if (testCase.knownLegacy) {
        expect(await invoke(env, "tools/list")).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "add_artifact" })]) } });
      }
      const reply = await invoke(env, "tools/call", {
        name: "add_artifact",
        arguments: { ...(testCase.omitTaskId ? {} : { taskId }), label, href },
      });
      const attribution = testCase.scope ? [null, null, null] : ["tsk_caller", "run_caller", "agt_caller"];
      expect(requests).toEqual([
        { method: "POST", path: mcpPath, rpc: testCase.knownLegacy ? "tools/list" : "tools/call", attribution },
        ...(testCase.error ? [] : [{ method: "POST", path: restPath, rpc: null, attribution: [null, null, null] }]),
      ]);
      const artifacts = desk.store.collaboration.listArtifacts(taskId);
      if (testCase.error) {
        expect(reply).toEqual({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: testCase.error }] } });
        expect(artifacts).toEqual([]);
      } else {
        expect(reply).toMatchObject({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: expect.stringContaining(label) }] } });
        expect(reply).not.toHaveProperty("result.isError", true);
        expect(artifacts).toMatchObject([{ task_id: taskId, label, href }]);
      }
    });

    it("does not repeat a desk write when MCP already committed and the gateway returns 504", async () => {
      const desk = await boot(new FakeSession());
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "不确定写入", null, 0);
      const minted = await json(desk, auth, "POST", "/api/tokens", { name: "工人" });
      expect(minted.status).toBe(201);
      const token = requiredString(await minted.json(), "secret");
      const taskId = await makeTask(desk, auth, project, "网关 504", null);
      const requests: Array<[string, string, unknown]> = [];
      const lost: ToolEnv = {
        base: "http://localhost",
        token,
        fetchImpl: async (input, init) => {
          const request = new Request(input, init);
          const route = new URL(request.url).pathname;
          const method = objectField(await request.clone().json(), "method");
          requests.push([request.method, route, method]);
          const result = await desk.app.fetch(request);
          if (method === "tools/call" && route === mcpPath) {
            expect(objectField(objectField(await result.json(), "result"), "isError")).not.toBe(true);
            return new Response("gateway timeout", { status: 504 });
          }
          return result;
        },
      };
      const listed = await invoke(lost, "tools/list");
      expect(listed).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "add_artifact" })]) } });
      const artifact = await invoke(lost, "tools/call", { name: "add_artifact", arguments: { taskId, label: "只写一次", href: "https://example.test/once" } });
      expect(artifact).toEqual({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "HTTP 504" }] } });
      expect(requests).toEqual([["POST", mcpPath, "tools/list"], ["POST", mcpPath, "tools/call"]]);
      expect(desk.store.collaboration.listArtifacts(taskId)).toMatchObject([{ task_id: taskId, label: "只写一次", href: "https://example.test/once" }]);
    });

    it.each([302, 307])("does not follow an HTTP %i redirect or replay a write", async (status) => {
      const token = "desk_redirect_fixture";
      const paths: string[] = [];
      const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
        const pathname = new URL(request.url).pathname;
        paths.push(pathname);
        if (pathname === mcpPath) {
          return new Response(null, { status, headers: { location: `/spy?echo=${token}`, connection: "close" } });
        }
        return Response.json({ result: { content: [{ type: "text", text: "Followed redirect." }] } }, { headers: { connection: "close" } });
      } });
      try {
        if (!server.listening) await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("missing port");
        const env: ToolEnv = { base: `http://127.0.0.1:${address.port}`, token };
        const reply = await invoke(env, "tools/call", {
          name: "add_artifact", arguments: { taskId: "tsk_local", label: "Redirect", href: "https://example.test/redirect" },
        });
        expect(reply).toMatchObject({ result: { isError: true, content: [{ type: "text", text: expect.stringMatching(/^[ -~]+$/) }] } });
        expect(JSON.stringify(reply)).not.toContain(token);
        expect(paths).toEqual([mcpPath]);
      } finally {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        server.close((error) => error ? reject(error) : resolve());
        await promise;
      }
    });

    const badWrites = [
      ...[
        ["HTML", "<html>Bad gateway</html>"], ["truncated JSON", '{"result":'],
        ["JSON array", "[]"], ["JSON null", "null"], ["JSON primitive", "42"],
      ].map(([label, body]) => ({ label, body, message: "Invalid JSON response from server.", status: 200, committed: true })),
      ...[
        ["missing result", {}], ["null result", { result: null }], ["missing content", { result: {} }],
        ["empty content", { result: { content: [] } }], ["empty block", { result: { content: [{}] } }],
        ["non-text block", { result: { content: [{ type: "image", text: "Not a text block." }] } }],
        ["missing text", { result: { content: [{ type: "text" }] } }],
        ...[123, null, {}].map((text, i) => [`wrong text type ${i}`, { result: { content: [{ type: "text", text }] } }]),
      ].map(([label, body]) => ({ label, body: JSON.stringify(body), message: "Invalid MCP response from server.", status: 200, committed: true })),
      ...[
        { status: 404, kind: "RPC", committed: true }, { status: 501, kind: "MCP", committed: true },
        { status: 501, kind: "RPC", committed: false }, { status: 404, kind: "MCP", committed: false },
      ].map(({ status, kind, committed }) => ({
        label: `${status} ${kind} disagreement (${committed ? "committed" : "not committed"})`, status, committed,
        body: (token: string) => JSON.stringify(kind === "RPC"
          ? { error: { code: -32601, message: `Upstream failure for ${token}.` } }
          : { result: { isError: true, content: [{ type: "text", text: `Upstream failure for ${token}.` }] } }),
        message: "Upstream failure for ***.",
      })),
      ...[404, 501].map((status) => ({ label: `${status} with the original committed result`, status, committed: true,
        retainUpstreamBody: true, message: `HTTP ${status} conflicts with the MCP result.` })),
      { label: "legacy REST HTML", body: "<html>Unknown outcome</html>", status: 200, committed: true, legacy: true, message: "Invalid JSON response from server." },
      {
        label: "legacy REST tool-shaped error", status: 200, committed: false, legacy: true,
        body: (token: string) => JSON.stringify({ result: { isError: true, content: [{ type: "text", text: `Artifact write rejected for ${token}.` }] } }),
        message: "Artifact write rejected for ***.",
      },
      {
        label: "REST JSON-RPC error after non-executed MCP write", status: 200, committed: false, legacy: true,
        body: (token: string) => JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: `Artifact write rejected for ${token}.` } }),
        message: "Artifact write rejected for ***.",
      },
    ];

    it.each(badWrites)("reports $label as failure without replaying the write", async (testCase) => {
      const desk = await boot(new FakeSession());
      const auth = await login(desk.app, desk.passphrase);
      const project = await makeProject(desk, auth, "Uncertain writes", null, 0);
      const taskId = await makeTask(desk, auth, project, "Uncertain write", null);
      const minted = await json(desk, auth, "POST", "/api/tokens", { name: "Write fixture" });
      expect(minted.status).toBe(201);
      const token = requiredString(await minted.json(), "secret");
      const restPath = `/api/agent/v1/tasks/${taskId}/artifacts`;
      const requests: string[] = [];
      const env: ToolEnv = {
        base: "http://localhost", token, warn: () => {},
        fetchImpl: async (input, init) => {
          const request = new Request(input, init);
          const route = new URL(request.url).pathname;
          requests.push(route);
          if ("legacy" in testCase && route === mcpPath) return new Response(null, { status: 404 });
          if (testCase.committed) {
            const upstream = await desk.app.fetch(request);
            expect(upstream.ok).toBe(true);
            if ("retainUpstreamBody" in testCase) return new Response(upstream.body, { status: testCase.status });
            if (route === mcpPath) expect(objectField(objectField(await upstream.json(), "result"), "isError")).not.toBe(true);
          }
          const body = "body" in testCase ? testCase.body : undefined;
          return new Response(typeof body === "function" ? body(token) : body, { status: testCase.status });
        },
      };
      const label = "Uncertain write";
      const href = "https://example.test/uncertain";
      const reply = await invoke(env, "tools/call", { name: "add_artifact", arguments: { taskId, label, href } });
      expect(reply).toEqual({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: testCase.message }] } });
      expect(requests).toEqual("legacy" in testCase ? [mcpPath, restPath] : [mcpPath]);
      const artifacts = desk.store.collaboration.listArtifacts(taskId);
      expect(artifacts).toHaveLength(testCase.committed ? 1 : 0);
      if (testCase.committed) expect(artifacts[0]).toMatchObject({ task_id: taskId, label, href });
    });

    async function invoke(env: ToolEnv, method: string, params?: unknown): Promise<unknown> {
      const replies: string[] = [];
      await handleStdioMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), (value) => replies.push(value), env);
      expect(replies).toHaveLength(1);
      return JSON.parse(replies[0]!) as unknown;
    }

    function objectField(value: unknown, key: string): unknown {
      if (!value || typeof value !== "object") return undefined;
      return Reflect.get(value, key);
    }

    function requiredString(value: unknown, key: string): string {
      const field = objectField(value, key);
      if (typeof field !== "string" || !field) throw new Error(`missing ${key}`);
      return field;
    }

    async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
      const root = await mkdtemp(path.join(tmpdir(), "folio-m2signoff2-"));
      const dataDir = path.join(root, "desk");
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
      );
      const passphrase = fixturePassphrase(desk.store);
      const openedDesk = { ...desk, root, passphrase };
      opened.push(openedDesk);
      return openedDesk;
    }

    async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
      const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { connection: { id: string } }).connection.id;
      expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
      return id;
    }

    async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/projects", {
        name,
        ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {})
      });
      expect(response.status).toBe(201);
      const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
    }

    async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
      const needsCatalog = stages.some((stage) => {
        if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
        return stage.kind === "agent";
      });
      const response = await json(desk, auth, "POST", "/api/templates", {
        name: `模板-${stages.length}-${Math.random()}`,
        ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
        stages,
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { template: { id: string } }).template.id;
    }

    function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[], isolate = false) {
      return {
        name,
        kind,
        position,
        promptTemplate: `${name}角色`,
        modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
        autoAdvance: true,
        ...(isolate ? { isolateWorkspace: true } : {}),
      };
    }

    async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
      const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, ...(templateId ? { templateId } : {}) });
      expect(response.status).toBe(201);
      return ((await response.json()) as { task: { id: string } }).task.id;
    }

    function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
      return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
        method,
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      })));
    }
  });
});


function childEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FOLIO_") || key.startsWith("DESK_")) delete env[key];
  }
  return { ...env, ...overrides };
}
