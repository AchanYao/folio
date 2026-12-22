import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { readSchedulingSettings } from "../server/scheduling-settings.js";
import { authed, boot, cleanup, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

describe("global scheduling settings", () => {
  it("defaults a fresh database to continue_current at version 0", () => {
    const store = new FolioStore(":memory:");
    expect(store.settings.getSetting("scheduling.config.v1")).toBeNull();
    expect(readSchedulingSettings(store)).toEqual({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    const columns = store.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "scheduling_policy")).toBe(false);
    store.close();
  });

  it("keeps continue_current when every old project used it, then leaves a later choice alone", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-schedule-global-"));
    const file = path.join(root, "desk.sqlite");
    writeLegacy(file, ["continue_current", "continue_current"]);
    const store = new FolioStore(file);
    expect(projectColumns(store).some((column) => column.name === "scheduling_policy")).toBe(false);
    expect(JSON.parse(store.settings.getSetting("scheduling.config.v1")!)).toMatchObject({ schedulingPolicy: "continue_current", version: 1 });
    store.settings.setSetting("scheduling.config.v1", JSON.stringify({ schedulingPolicy: "earlier_first", version: 4, updatedAt: "t" }));
    store.close();
    const again = new FolioStore(file);
    expect(JSON.parse(again.settings.getSetting("scheduling.config.v1")!)).toMatchObject({ schedulingPolicy: "earlier_first", version: 4 });
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("promotes any earlier_first project to the global rule once", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-schedule-earlier-"));
    const file = path.join(root, "desk.sqlite");
    writeLegacy(file, ["continue_current", "earlier_first"]);
    const store = new FolioStore(file);
    expect(projectColumns(store).some((column) => column.name === "scheduling_policy")).toBe(false);
    expect(JSON.parse(store.settings.getSetting("scheduling.config.v1")!)).toMatchObject({ schedulingPolicy: "earlier_first", version: 1 });
    store.settings.setSetting("scheduling.config.v1", JSON.stringify({ schedulingPolicy: "continue_current", version: 2, updatedAt: "t" }));
    store.close();
    const again = new FolioStore(file);
    expect(JSON.parse(again.settings.getSetting("scheduling.config.v1")!)).toEqual({ schedulingPolicy: "continue_current", version: 2, updatedAt: "t" });
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("reads and writes the global rule with a version check on human, admin, and MCP surfaces", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const first = await json(desk, auth, "GET", "/api/settings/scheduling");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });

    const missing = await json(desk, auth, "PATCH", "/api/settings/scheduling", { schedulingPolicy: "earlier_first" });
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("bad_field");
    for (const body of [{ version: 0 }, { schedulingPolicy: "fifo", version: 0 }, { schedulingPolicy: "earlier_first", version: -1 }, { schedulingPolicy: "earlier_first", version: 1.5 }]) {
      const rejected = await json(desk, auth, "PATCH", "/api/settings/scheduling", body);
      expect(rejected.status).toBe(400);
      expect(await errorCode(rejected)).toBe("bad_field");
    }

    const saved = await json(desk, auth, "PATCH", "/api/settings/scheduling", { schedulingPolicy: "earlier_first", version: 0 });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json() as { schedulingPolicy: string; version: number; updatedAt: string };
    expect(savedBody).toMatchObject({ schedulingPolicy: "earlier_first", version: 1 });
    expect(savedBody.updatedAt).toEqual(expect.any(String));
    const stale = await json(desk, auth, "PATCH", "/api/settings/scheduling", { schedulingPolicy: "continue_current", version: 0 });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("conflict");
    expect(await (await json(desk, auth, "GET", "/api/settings/scheduling")).json()).toMatchObject({ schedulingPolicy: "earlier_first", version: 1 });

    const admin = await issueAdmin(desk, auth);
    const adminRead = await agentJson(desk, admin, "GET", "/api/agent/v1/settings/scheduling");
    expect(adminRead.status).toBe(200);
    expect(await adminRead.json()).toMatchObject({ schedulingPolicy: "earlier_first", version: 1 });
    const adminWrite = await agentJson(desk, admin, "PATCH", "/api/agent/v1/settings/scheduling", { schedulingPolicy: "continue_current", version: 1 });
    expect(adminWrite.status).toBe(200);
    expect(await adminWrite.json()).toMatchObject({ schedulingPolicy: "continue_current", version: 2 });
    const adminStale = await agentJson(desk, admin, "PATCH", "/api/agent/v1/settings/scheduling", { schedulingPolicy: "earlier_first", version: 1 });
    expect(adminStale.status).toBe(409);

    const tools = await rpc(desk, admin, "tools/list", {});
    const schema = toolProperty(tools, "update_scheduling_settings", "schedulingPolicy");
    expect(schema).toMatchObject({ type: "string", enum: ["continue_current", "earlier_first"] });
    expect(JSON.stringify(toolInput(tools, "update_scheduling_settings"))).not.toMatch(/anyOf|oneOf/);
    expect(toolProperty(tools, "create_project", "schedulingPolicy")).toBeNull();
    expect(toolProperty(tools, "update_project", "schedulingPolicy")).toBeNull();
    const read = await rpc(desk, admin, "tools/call", { name: "get_scheduling_settings", arguments: {} });
    expect(toolJson(read)).toMatchObject({ schedulingPolicy: "continue_current", version: 2 });
    const write = await rpc(desk, admin, "tools/call", { name: "update_scheduling_settings", arguments: { schedulingPolicy: "earlier_first", version: 2 } });
    expect(toolJson(write)).toMatchObject({ schedulingPolicy: "earlier_first", version: 3 });
    const conflict = await rpc(desk, admin, "tools/call", { name: "update_scheduling_settings", arguments: { schedulingPolicy: "continue_current", version: 2 } });
    expect(toolCode(conflict)).toBe("conflict");
    expect(toolCode(await rpc(desk, admin, "tools/call", { name: "update_scheduling_settings", arguments: { schedulingPolicy: "nope", version: 3 } }))).toBe("bad_field");
    expect(readSchedulingSettings(desk.store)).toMatchObject({ schedulingPolicy: "earlier_first", version: 3 });
  });

  it("compares a project's concurrency limit without letting a rename overwrite it", async () => {
    const desk = await open();
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/projects", { name: "甲", maxConcurrency: 2 });
    expect(created.status).toBe(201);
    const project = (await created.json() as { project: { id: string; maxConcurrency: number } }).project;
    expect(project).not.toHaveProperty("schedulingPolicy");
    expect(project.maxConcurrency).toBe(2);

    const renamed = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { name: "乙" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json() as { project: { name: string; maxConcurrency: number } }).project).toMatchObject({ name: "乙", maxConcurrency: 2 });

    const lost = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { maxConcurrency: 4, expectedMaxConcurrency: 0 });
    expect(lost.status).toBe(409);
    expect(await errorCode(lost)).toBe("conflict");
    expect(desk.store.tasks.getProject(project.id)?.max_concurrency).toBe(2);

    const matched = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { maxConcurrency: 4, expectedMaxConcurrency: 2 });
    expect(matched.status).toBe(200);
    expect(desk.store.tasks.getProject(project.id)?.max_concurrency).toBe(4);

    for (const expectedMaxConcurrency of [-1, 1.5, 101, "2"]) {
      const rejected = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { expectedMaxConcurrency });
      expect(rejected.status).toBe(400);
      expect(await errorCode(rejected)).toBe("bad_field");
    }
    expect(desk.store.tasks.getProject(project.id)?.max_concurrency).toBe(4);

    const admin = await issueAdmin(desk, auth);
    const adminLost = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${project.id}`, { maxConcurrency: 1, expectedMaxConcurrency: 2 });
    expect(adminLost.status).toBe(409);
    expect(desk.store.tasks.getProject(project.id)?.max_concurrency).toBe(4);
    const viaTool = await rpc(desk, admin, "tools/call", { name: "update_project", arguments: { id: project.id, maxConcurrency: 6, expectedMaxConcurrency: 4 } });
    expect(toolJson(viaTool)).toMatchObject({ project: { maxConcurrency: 6 } });
    expect(toolJson(viaTool).project).not.toHaveProperty("schedulingPolicy");
    const explicit = await rpc(desk, admin, "tools/call", { name: "create_project", arguments: { name: "丙", schedulingPolicy: "earlier_first" } });
    expect(toolCode(explicit)).toBe("bad_field");
    expect(desk.store.tasks.listProjects().some((item) => item.name === "丙")).toBe(false);
  });
});

function writeLegacy(file: string, policies: string[]) {
  const raw = new Database(file);
  raw.exec(`CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    max_concurrency INTEGER NOT NULL DEFAULT 0,
    scheduling_policy TEXT NOT NULL DEFAULT 'continue_current',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const insert = raw.prepare("INSERT INTO projects(id, name, summary, scheduling_policy, created_at, updated_at) VALUES (?, ?, '', ?, 't0', 't0')");
  policies.forEach((policy, index) => insert.run(`prj_${index}`, `项目${index}`, policy));
  raw.close();
}

function projectColumns(store: FolioStore): Array<{ name: string }> {
  return store.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
}

async function open() {
  const desk = await boot();
  opened.push(desk);
  return desk;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return response.json() as Promise<unknown>;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return (await response.json() as { secret: string }).secret;
}

async function errorCode(response: Response) {
  const body = await response.json() as { error?: { code?: string } };
  return body.error?.code;
}

function toolInput(body: unknown, name: string): unknown {
  if (!body || typeof body !== "object" || !("result" in body)) return null;
  const result = body.result;
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) return null;
  const tool = result.tools.find((item) => item && typeof item === "object" && "name" in item && item.name === name);
  if (!tool || typeof tool !== "object" || !("inputSchema" in tool)) return null;
  return tool.inputSchema;
}

function toolProperty(body: unknown, name: string, property: string): unknown {
  const schema = toolInput(body, name);
  if (!schema || typeof schema !== "object" || !("properties" in schema)) return null;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || !(property in properties)) return null;
  return properties[property as keyof typeof properties];
}

function toolText(body: unknown): string {
  if (!body || typeof body !== "object" || !("result" in body)) return "";
  const result = body.result;
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
  const first = result.content[0];
  return first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : "";
}

function toolJson(body: unknown): { project?: { maxConcurrency?: number }; schedulingPolicy?: string; version?: number } {
  return JSON.parse(toolText(body)) as { project?: { maxConcurrency?: number }; schedulingPolicy?: string; version?: number };
}

function toolCode(body: unknown): string | null {
  const text = toolText(body);
  if (!text) return null;
  const parsed = JSON.parse(text) as { code?: string; error?: { code?: string } };
  return parsed.error?.code ?? parsed.code ?? null;
}

