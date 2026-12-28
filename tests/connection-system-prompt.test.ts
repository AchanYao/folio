import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, sampleAgent } from "./helpers.js";
import type { FakeSession } from "./helpers.js";

type Booted = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
const opened: Booted[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
  for (const dir of dirs.splice(0)) {
    await cleanup(dir);
  }
});

async function setupDesk() {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const human = (pathName: string, method: string, body?: unknown, headers?: Record<string, string>) =>
    desk.app.request(`http://localhost/api${pathName}`, authed(auth, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const issueAdmin = async () => {
    const response = await human("/tokens", "POST", { name: "System prompt admin" });
    expect(response.status).toBe(201);
    return (await response.json() as { secret: string }).secret;
  };
  return { ...desk, auth, human, issueAdmin };
}

describe("host system prompt", () => {
  it("upgrades an existing connections table without system_prompt to empty string idempotently", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "folio-sysprompt-mig-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "desk.sqlite");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'direct',
        relay_security TEXT,
        watch_enabled INTEGER NOT NULL DEFAULT 0,
        inject_folio_mcp INTEGER NOT NULL DEFAULT 1,
        server_id TEXT,
        endpoint_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO connections (id, name, url, created_at, updated_at)
      VALUES ('con_old', 'Legacy host', 'ws://127.0.0.1:6767/ws', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    raw.close();

    const first = new FolioStore(dbPath);
    expect(first.connections.getConnection("con_old")?.system_prompt).toBe("");
    first.close();

    const second = new FolioStore(dbPath);
    expect(second.connections.getConnection("con_old")?.system_prompt).toBe("");
    second.close();
  });

  it("validates, trims, clears, preserves on omit, and avoids unwatch or overwriting concurrent updates", async () => {
    const desk = await setupDesk();
    const created = await desk.human("/connections", "POST", {
      name: "Host A",
      url: "ws://127.0.0.1:6767/ws",
      systemPrompt: "  Follow repo rules.  ",
    });
    expect(created.status).toBe(201);
    const { connection: c1 } = await created.json() as { connection: { id: string; systemPrompt: string; injectFolioMcp: boolean } };
    expect(c1.systemPrompt).toBe("Follow repo rules.");

    // Seed observation, catalog, and password to prove systemPrompt PATCH leaves them untouched.
    const connectionId = c1.id;
    desk.secrets.set(connectionId, "secret-fixture-value");
    desk.store.connections.replaceObservations(connectionId, [{
      connection_id: connectionId,
      agent_id: "agt_obs",
      payload_json: JSON.stringify(sampleAgent({ id: "agt_obs" })),
      observed_at: "2026-12-20T00:00:00.000Z",
    }]);
    const seq = desk.store.connections.reserveModelCatalogFetch(connectionId, 0)!;
    desk.store.connections.saveModelCatalog({
      connectionId,
      endpointGeneration: 0,
      seq,
      providers: [{ id: "codex", label: "Codex", enabled: true, status: "ready", modes: [], models: [{ id: "gpt", label: "GPT" }] }],
      fetchedAt: "2026-12-20T00:00:00.000Z",
    });
    const unwatchSpy = vi.spyOn(desk.bridge, "unwatch");

    // POST omitting systemPrompt or passing null/blank defaults to ""
    const postDefault = await desk.human("/connections", "POST", { name: "Host B", url: "ws://127.0.0.1:6768/ws" });
    expect(postDefault.status).toBe(201);
    expect((await postDefault.json() as { connection: { systemPrompt: string } }).connection.systemPrompt).toBe("");

    const postNull = await desk.human("/connections", "POST", { name: "Host C", url: "ws://127.0.0.1:6769/ws", systemPrompt: null });
    expect(postNull.status).toBe(201);
    expect((await postNull.json() as { connection: { systemPrompt: string } }).connection.systemPrompt).toBe("");

    // PATCH omitting systemPrompt keeps the saved value
    const rename = await desk.human(`/connections/${connectionId}`, "PATCH", { name: "Host A2" });
    expect(rename.status).toBe(200);
    expect((await rename.json() as { connection: { systemPrompt: string; name: string } }).connection).toMatchObject({
      name: "Host A2",
      systemPrompt: "Follow repo rules.",
    });

    // Exact 20,000 chars after trim succeeds
    const maxPrompt = `  ${"x".repeat(20_000)}  `;
    const atLimit = await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: maxPrompt });
    expect(atLimit.status).toBe(200);
    expect((await atLimit.json() as { connection: { systemPrompt: string } }).connection.systemPrompt.length).toBe(20_000);

    // Updating systemPrompt alone must not unwatch, bump endpoint_generation, clear catalog/observations, or alter password
    expect(unwatchSpy).not.toHaveBeenCalled();
    expect(desk.store.connections.getConnection(connectionId)?.endpoint_generation).toBe(0);
    expect(desk.store.connections.listObservations(connectionId)).toHaveLength(1);
    expect(desk.store.connections.getModelCatalog(connectionId)?.providers).toHaveLength(1);
    expect(desk.secrets.has(connectionId)).toBe(true);

    // Concurrent PATCH calls for systemPrompt and injectFolioMcp must not overwrite each other
    const [p1, p2] = await Promise.all([
      desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "Updated prompt" }),
      desk.human(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false }),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    const finalRow = desk.store.connections.getConnection(connectionId)!;
    expect(finalRow.system_prompt).toBe("Updated prompt");
    expect(finalRow.inject_folio_mcp).toBe(0);

    // Validation errors: too long (> 20,000 after trim) and non-string/non-null
    const tooLong = await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "y".repeat(20_001) }, { "x-folio-language": "en" });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toMatchObject({
      error: { code: "bad_field", message: "System prompt is too long (length 20001, max 20000)." },
    });

    const badType = await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: 123 }, { "x-folio-language": "zh-CN" });
    expect(badType.status).toBe(400);
    expect(await badType.json()).toMatchObject({
      error: { code: "bad_field", message: "系统提示词需要是文字。" },
    });

    // Whitespace-only and null clear to ""
    const blankClear = await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "  \n\t  " });
    expect(blankClear.status).toBe(200);
    expect((await blankClear.json() as { connection: { systemPrompt: string } }).connection.systemPrompt).toBe("");

    expect((await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "Temp" })).status).toBe(200);
    const nullClear = await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: null });
    expect(nullClear.status).toBe(200);
    expect((await nullClear.json() as { connection: { systemPrompt: string } }).connection.systemPrompt).toBe("");
  });

  it("exposes systemPrompt read-only to admin REST/MCP and keeps it out of stage tokens and shares", async () => {
    const desk = await setupDesk();
    const created = await desk.human("/connections", "POST", {
      name: "Shared host",
      url: "ws://127.0.0.1:6767/ws",
      systemPrompt: "Host-wide guidance",
    });
    const { connection } = await created.json() as { connection: { id: string } };
    const admin = await desk.issueAdmin();

    const restList = await desk.app.request("http://localhost/api/agent/v1/connections", {
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(restList.status).toBe(200);
    const restBody = await restList.json() as { connections: Array<{ id: string; systemPrompt: string }> };
    expect(restBody.connections.find((item) => item.id === connection.id)?.systemPrompt).toBe("Host-wide guidance");

    const mcpList = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_connections", arguments: {} } }),
    });
    expect(mcpList.status).toBe(200);
    const mcpBody = await mcpList.json() as { result?: { content?: Array<{ text: string }> } };
    const parsedMcp = JSON.parse(mcpBody.result!.content![0]!.text) as { connections: Array<{ id: string; systemPrompt: string }> };
    expect(parsedMcp.connections.find((item) => item.id === connection.id)?.systemPrompt).toBe("Host-wide guidance");

    // Admin has no write route for connections.
    const adminPatch = await desk.app.request(`http://localhost/api/agent/v1/connections/${connection.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ systemPrompt: "Hijacked" }),
    });
    expect([404, 405]).toContain(adminPatch.status);
    expect(desk.store.connections.getConnection(connection.id)?.system_prompt).toBe("Host-wide guidance");

    // Public share does not include host systemPrompt.
    const { project } = await (await desk.human("/projects", "POST", { name: "P" })).json() as { project: { id: string } };
    const { task } = await (await desk.human("/tasks", "POST", { title: "Shared task", projectId: project.id })).json() as { task: { id: string } };
    const shareCreate = await desk.human(`/tasks/${task.id}/shares`, "POST", {
      includeComments: true,
      includeWorkflow: true,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }, { origin: "http://localhost" });
    expect(shareCreate.status).toBe(201);
    const { token } = await shareCreate.json() as { token: string };
    const shareRes = await desk.app.request("http://localhost/api/share", {
      headers: { [SHARE_HEADER]: token },
    });
    expect(shareRes.status).toBe(200);
    expect(await shareRes.text()).not.toContain("Host-wide guidance");
  });

  it.each([true, false])("injects host systemPrompt on new stage agents regardless of MCP injection, omits when empty, and leaves running/reused sessions untouched (inject: %s)", async (inject) => {
    const desk = await setupDesk();
    const connectionId = catalogConnectionFor(desk.store);
    desk.session.holdWaits = true;
    await desk.bridge.watch(connectionId);
    expect((await desk.human(`/connections/${connectionId}`, "PATCH", {
      injectFolioMcp: inject,
      systemPrompt: "Host system directive",
    })).status).toBe(200);

    const { project } = await (await desk.human("/projects", "POST", {
      name: "SysPrompt", defaultConnectionId: connectionId, defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await desk.human("/templates", "POST", {
      name: "SysPrompt", catalogConnectionId: connectionId, reuseStageAgent: true,
      stages: [{ name: "Implement", kind: "agent", provider: "omp/viate/grok-4.7", promptTemplate: "" }],
    })).json() as { template: { id: string } };
    const { task } = await (await desk.human("/tasks", "POST", {
      title: "Prompt check", projectId: project.id, templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await desk.human(`/tasks/${task.id}/start`, "POST", {})).status).toBe(200);

    const firstCreate = desk.session.creates[0]!.options;
    expect(firstCreate.systemPrompt).toBe("Host system directive");
    if (!inject) {
      expect(Object.keys(firstCreate.env ?? {}).sort()).toEqual(["FOLIO_STAGE_RUN_ID", "FOLIO_TASK_ID"]);
      expect(firstCreate).not.toHaveProperty("mcpServers");
      expect(firstCreate).not.toHaveProperty("toolPolicy");
    } else {
      expect(firstCreate.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
      expect(firstCreate.mcpServers?.folio).toBeDefined();
    }

    // Stage token cannot access /api/agent/v1/connections.
    if (firstCreate.env?.FOLIO_TOKEN) {
      const denied = await desk.app.request("http://localhost/api/agent/v1/connections", {
        headers: { authorization: `Bearer ${firstCreate.env.FOLIO_TOKEN}` },
      });
      expect(denied.status).toBe(403);
    }

    // Updating systemPrompt while running must not message, interrupt, or restart the active session.
    const sendsBefore = desk.session.sends.length;
    const createsBefore = desk.session.creates.length;
    expect((await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "Changed directive" })).status).toBe(200);
    expect(desk.session.sends).toHaveLength(sendsBefore);
    expect(desk.session.creates).toHaveLength(createsBefore);

    // Same-session reuse after send-back must still reuse without creating a new agent or passing systemPrompt.
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(task.id)!.current_run_id!)!;
    await desk.engine.rejectStage(task.id, run.task_stage_id, { kind: "human", name: "Owner" }, { reason: "Redo", expectedRunId: run.id });
    await desk.bridge.drain();
    expect(desk.session.creates).toHaveLength(createsBefore);
    expect(desk.session.sends).toHaveLength(sendsBefore + 1);
    expect(desk.session.sends.at(-1)!.text).not.toContain("Changed directive");

    // Clearing systemPrompt omits the key on subsequent newly created stage agents.
    expect((await desk.human(`/connections/${connectionId}`, "PATCH", { systemPrompt: "" })).status).toBe(200);
    const { task: secondTask } = await (await desk.human("/tasks", "POST", {
      title: "Empty prompt check", projectId: project.id, templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, secondTask.id, template.id);
    expect((await desk.human(`/tasks/${secondTask.id}/start`, "POST", {})).status).toBe(200);
    const secondCreate = desk.session.creates.at(-1)!.options;
    expect("systemPrompt" in secondCreate).toBe(false);
  });
});
