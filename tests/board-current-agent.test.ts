import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StageRunRow } from "../server/store/stage-runs.js";
import type { OpenedFolio } from "../server/open.js";
import type { TaskCurrentAgentDto, TaskDto } from "../shared/dto/task.js";
import { resolveListedCurrentAgents } from "../server/paseo/current-agent.js";
import type { FakeSession } from "./helpers.js";
import { buildPaseoAgentUrl } from "../server/paseo/web-url.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

describe("paseo agent url", () => {
  it("builds a single-session route and never falls back to the homepage", () => {
    expect(buildPaseoAgentUrl({
      webBaseUrl: "https://app.paseo.sh/",
      serverId: "srv_123",
      agentId: "agt_1",
    })).toBe("https://app.paseo.sh/h/srv_123/agent/agt_1");
    expect(buildPaseoAgentUrl({
      webBaseUrl: "https://paseo.example.com/app/",
      serverId: "srv/a b",
      agentId: "agt 1",
    })).toBe(`https://paseo.example.com/app/h/${encodeURIComponent("srv/a b")}/agent/${encodeURIComponent("agt 1")}`);
    for (const input of [
      { webBaseUrl: "https://app.paseo.sh", serverId: "  ", agentId: "agt" },
      { webBaseUrl: "https://app.paseo.sh", serverId: "srv", agentId: " " },
      { webBaseUrl: "https://app.paseo.sh", serverId: null, agentId: "agt" },
      { webBaseUrl: "https://app.paseo.sh", serverId: "srv", agentId: null },
      { webBaseUrl: "https://app.paseo.sh", serverId: ".", agentId: "agt" },
      { webBaseUrl: "https://app.paseo.sh", serverId: "srv", agentId: ".." },
      { webBaseUrl: "   ", serverId: "srv", agentId: "agt" },
    ]) {
      const url = buildPaseoAgentUrl(input);
      expect(url).toBeNull();
    }
  });
});

type ListedTask = TaskDto & { currentAgent?: TaskCurrentAgentDto | null };

type BoardAgentFixture = {
  desk: OpenedFolio & { root: string; passphrase: string; session: FakeSession };
  request: (method: string, route: string, data?: unknown) => Response | Promise<Response>;
  connectionA: string;
  connectionB: string;
  idOf: (title: string) => string;
  runOf: (title: string) => StageRunRow;
  byTitle: (tasks: ListedTask[], title: string) => ListedTask;
  listed: () => Promise<ListedTask[]>;
  reset: (title: string) => Promise<void>;
};

describe("board current agent projection", () => {
  const desks: Array<{ root: string; close: () => Promise<void> }> = [];
  let fx: BoardAgentFixture;

  beforeAll(async () => {
    fx = await setup(desks);
  });

  afterAll(async () => {
    for (const desk of desks.splice(0)) {
      await desk.close();
      await cleanup(desk.root);
    }
  });

  it("shows the live host, model, and session url for two hosts that share a name", async () => {
    const tasks = await fx.listed();
    const alpha = fx.byTitle(tasks, "Alpha");
    const beta = fx.byTitle(tasks, "Beta");
    expect(alpha.currentAgent).toMatchObject({
      state: "running",
      label: "grok-4.7",
      connectionId: fx.connectionA,
      stageRunId: fx.runOf("Alpha").id,
      url: `https://app.paseo.sh/h/srv_alpha/agent/${fx.runOf("Alpha").paseo_agent_id}`,
    });
    expect(beta.currentAgent).toMatchObject({
      state: "running",
      label: "grok-4.7",
      connectionId: fx.connectionB,
      url: `https://app.paseo.sh/h/srv_beta/agent/${fx.runOf("Beta").paseo_agent_id}`,
    });
    expect(alpha.currentAgent?.hostName).toBe(`Mac · ${fx.connectionA.slice(-4)}`);
    expect(beta.currentAgent?.hostName).toBe(`Mac · ${fx.connectionB.slice(-4)}`);
    expect(alpha.currentAgent?.label).not.toContain("Alpha");
    expect(alpha.currentAgent?.url).not.toBe("https://app.paseo.sh");
    expect(alpha.currentAgent?.url).not.toContain("b64_");

    const detail = await (await fx.request("GET", `/api/tasks/${alpha.id}`)).json() as { task: ListedTask };
    expect(detail.task).not.toHaveProperty("currentAgent");
    const token = await (await fx.request("POST", "/api/tokens", { name: "核对", scope: "admin" })).json() as { secret: string };
    const agentList = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      headers: { authorization: `Bearer ${token.secret}` },
    });
    expect(agentList.status).toBe(200);
    const agentTasks = (await agentList.json() as { tasks: ListedTask[] }).tasks;
    expect(agentTasks.length).toBeGreaterThan(0);
    for (const task of agentTasks) expect(task).not.toHaveProperty("currentAgent");
  });

  it("labels an external session with its title and redacts secrets", async () => {
    const run = fx.runOf("Beta");
    const secret = ["sk", "live", "boardprobe"].join("_");
    fx.desk.store.runs.markExternalSession(run.id);
    const now = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(run.id, { paseo_agent_title: "保存的会话名", updated_at: now });
    const agent = fx.desk.session.agents.find((item) => item.id === run.paseo_agent_id);
    if (!agent) throw new Error("missing beta agent");
    agent.title = `实时 ${secret}`;
    fx.desk.session.emitAgents();
    const beta = fx.byTitle(await fx.listed(), "Beta");
    expect(beta.currentAgent?.label).toContain("实时");
    expect(beta.currentAgent?.label).not.toContain(secret);
    expect(beta.currentAgent?.label).toContain("[REDACTED]");
    expect(beta.currentAgent?.state).toBe("running");
  });

  it("does not invent a running state when the host, snapshot, or session is not live", async () => {
    await fx.reset("Alpha");
    const run = fx.runOf("Alpha");
    const agentId = run.paseo_agent_id;
    if (!agentId) throw new Error("missing agent");

    fx.desk.session.state = { status: "disconnected" };
    let listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("disconnected");
    expect(listed.currentAgent?.url).toContain(`/agent/${agentId}`);
    expect(fx.desk.bridge.viewOne(fx.connectionA).connection).toBe("connected");
    expect(JSON.stringify(listed)).not.toContain("正在执行");

    fx.desk.session.state = { status: "connected" };
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("running");

    fx.desk.session.state = { status: "disconnected" };
    await expect(fx.desk.bridge.inspectLive(fx.connectionA, agentId)).rejects.toThrow();
    fx.desk.session.state = { status: "connected" };
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("unknown");
    expect(listed.currentAgent?.url).toContain(`/agent/${agentId}`);
    const cleared = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(run.id, { status: "running", paseo_unreachable_at: null, updated_at: cleared });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("unknown");
    expect(listed.currentAgent?.url).toContain(`/agent/${agentId}`);
    fx.desk.session.emitAgents();
    const restored = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(run.id, { status: "running", paseo_unreachable_at: null, updated_at: restored });
    fx.desk.store.tasks.updateTask(fx.idOf("Alpha"), { status: "in_progress", workflow_state: "running", updated_at: restored });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("running");

    const now = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(run.id, { status: "running", paseo_unreachable_at: now, updated_at: now });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("unknown");
    expect(listed.currentAgent?.url).toContain(`/agent/${agentId}`);

    await fx.reset("Alpha");
    fx.desk.store.connections.updateConnection(fx.connectionA, { server_id: null, updated_at: new Date().toISOString() });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("running");
    expect(listed.currentAgent?.url).toBeNull();

    await fx.reset("Alpha");
    const row = fx.desk.store.tasks.getTask(fx.idOf("Alpha"))!;
    const denied = resolveListedCurrentAgents(fx.desk.store, [row], {
      observe: () => ({ connection: "connected", subscription: "healthy", snapshotReady: true, endpointMatched: true, liveAgent: null }),
      webBaseUrl: "https://app.paseo.sh",
      secrets: [],
    });
    expect(denied.get(row.id)).toMatchObject({ state: "unknown", url: null });
    const archived = resolveListedCurrentAgents(fx.desk.store, [row], {
      observe: () => ({
        connection: "connected",
        subscription: "healthy",
        snapshotReady: true,
        endpointMatched: true,
        liveAgent: { ...fx.desk.session.agents.find((item) => item.id === agentId)!, archivedAt: "2026-12-13T00:00:00.000Z" },
      }),
      webBaseUrl: "https://app.paseo.sh",
      secrets: [],
    });
    expect(archived.get(row.id)).toMatchObject({ state: "unknown", url: null });
  });

  it("stops saying the agent is running when it is idle, waiting, or the binding changed", async () => {
    await fx.reset("Alpha");
    const run = fx.runOf("Alpha");
    const agent = fx.desk.session.agents.find((item) => item.id === run.paseo_agent_id);
    if (!agent) throw new Error("missing agent");
    agent.status = "idle";
    agent.activeTurn = null;
    fx.desk.session.emitAgents();
    let listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("awaiting_delivery");
    expect(listed.currentAgent?.url).toBeTruthy();

    agent.status = "error";
    fx.desk.session.emitAgents();
    const now = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", updated_at: now });
    fx.desk.store.tasks.updateTask(fx.idOf("Alpha"), { workflow_state: "awaiting_delivery", status: "in_progress", updated_at: now });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("awaiting_delivery");

    await fx.reset("Alpha");
    const fresh = fx.desk.session.agents.find((item) => item.id === fx.runOf("Alpha").paseo_agent_id);
    if (!fresh) throw new Error("missing agent");
    fresh.pendingPermissions = [{ id: "perm_1", name: "bash", kind: "exec", title: null, description: null }];
    fresh.status = "running";
    fx.desk.session.emitAgents();
    const blockedAt = new Date().toISOString();
    fx.desk.store.tasks.updateTask(fx.idOf("Alpha"), { status: "blocked", workflow_state: "blocked", updated_at: blockedAt });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent?.state).toBe("permission");
    expect(listed.currentAgent?.url).toContain("/agent/");

    await fx.reset("Alpha");
    fx.desk.store.connections.updateConnection(fx.connectionA, { endpoint_generation: 1, updated_at: new Date().toISOString() });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent).toMatchObject({ state: "unknown", url: null });

    await fx.reset("Alpha");
    const switching = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(fx.runOf("Alpha").id, { status: "running", pending_switch_json: "{}", updated_at: switching });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent).toMatchObject({ state: "unknown", url: null });

    await fx.reset("Alpha");
    const starting = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(fx.runOf("Alpha").id, {
      status: "starting", spawn_nonce: "nonce_same", unreconciled_nonce: "nonce_same", updated_at: starting,
    });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent).toMatchObject({ state: "unknown", url: null });
    expect(listed.currentRunUnreconciled).toBe(true);

    await fx.reset("Alpha");
    const parked = new Date().toISOString();
    fx.desk.store.runs.updateStageRun(fx.runOf("Alpha").id, { status: "running", auto_reject_parked: 1, updated_at: parked });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent).toBeNull();

    await fx.reset("Alpha");
    fx.desk.store.runs.updateStageRun(fx.runOf("Alpha").id, { paseo_agent_id: null, updated_at: new Date().toISOString() });
    listed = fx.byTitle(await fx.listed(), "Alpha");
    expect(listed.currentAgent).toBeNull();
  });

  it("omits the row when no agent is responsible", async () => {
    const tasks = await fx.listed();
    for (const title of ["待办", "人工", "延时"]) {
      expect(fx.byTitle(tasks, title).currentAgent).toBeNull();
    }
    const now = new Date().toISOString();
    await fx.reset("Alpha");
    const id = fx.idOf("Alpha");
    for (const workflow of ["waiting_slot", "waiting_dependencies", "waiting_timer", "failed", "idle"] as const) {
      fx.desk.store.tasks.updateTask(id, { workflow_state: workflow, updated_at: now });
      expect(fx.byTitle(await fx.listed(), "Alpha").currentAgent).toBeNull();
    }
    fx.desk.store.tasks.updateTask(id, { status: "done", workflow_state: "completed", completed_at: now, updated_at: now });
    expect(fx.byTitle(await fx.listed(), "Alpha").currentAgent).toBeNull();
    fx.desk.store.tasks.updateTask(id, {
      status: "closed", workflow_state: "closed", closed_at: now, closed_by: "Owner", close_reason: "不做", updated_at: now,
    });
    expect(fx.byTitle(await fx.listed(), "Alpha").currentAgent).toBeNull();
  });
});

async function setup(desks: Array<{ root: string; close: () => Promise<void> }>): Promise<BoardAgentFixture> {
  const desk = await boot();
  desks.push(desk);
  const { store, session, bridge } = desk;
  const auth = await login(desk.app, desk.passphrase);
  const request = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, authed(auth, {
    method, body: data === undefined ? undefined : JSON.stringify(data),
  }));
  session.holdWaits = true;
  const connectionA = catalogConnectionFor(store);
  const now = new Date().toISOString();
  const connectionB = "con_beta_host01";
  store.connections.insertConnection({
    id: connectionB,
    name: "Mac",
    url: "ws://127.0.0.1:9/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 0,
    inject_folio_mcp: 1, system_prompt: "",
    server_id: null,
    endpoint_generation: 0,
    created_at: now,
    updated_at: now,
  });
  store.connections.updateConnection(connectionA, { name: "Mac", updated_at: now });
  session.serverId = "srv_alpha";
  await bridge.watch(connectionA);
  session.serverId = "srv_beta";
  await bridge.watch(connectionB);
  const projectA = (await (await request("POST", "/api/projects", { name: "甲", defaultConnectionId: connectionA, defaultCwd: "/repo" })).json()).project.id as string;
  const projectB = (await (await request("POST", "/api/projects", { name: "乙", defaultConnectionId: connectionB, defaultCwd: "/repo" })).json()).project.id as string;
  const template = (await (await request("POST", "/api/templates", {
    name: "开发",
    catalogConnectionId: connectionA,
    stages: [{ kind: "agent", name: "开发", provider: "omp/viate/grok-4.7", autoAdvance: true }],
  })).json()).template.id as string;
  const humanTemplate = (await (await request("POST", "/api/templates", {
    name: "人工",
    catalogConnectionId: connectionA,
    stages: [{ kind: "human_only", name: "验收" }],
  })).json()).template.id as string;
  const delayTemplate = (await (await request("POST", "/api/templates", {
    name: "延时",
    catalogConnectionId: connectionA,
    stages: [{ kind: "delay", name: "等待", delaySeconds: 30 }],
  })).json()).template.id as string;

  async function create(projectId: string, title: string, templateId: string | null, start: boolean) {
    const created = (await (await request("POST", "/api/tasks", { projectId, title, templateId })).json()).task.id as string;
    if (templateId) bindTaskSnapshot(store, created, templateId);
    if (start) expect((await request("POST", `/api/tasks/${created}/start`, {})).status).toBe(200);
    return created;
  }

  const ids = new Map<string, string>();
  ids.set("Alpha", await create(projectA, "Alpha", template, true));
  ids.set("Beta", await create(projectB, "Beta", template, true));
  ids.set("待办", await create(projectA, "待办", null, false));
  ids.set("人工", await create(projectA, "人工", humanTemplate, true));
  ids.set("延时", await create(projectA, "延时", delayTemplate, true));

  const originals = new Map<string, { agentId: string | null; serverId: string | null; generation: number }>();
  for (const title of ["Alpha", "Beta"]) {
    const run = store.runs.getStageRun(store.tasks.getTask(ids.get(title)!)!.current_run_id!)!;
    const connection = store.connections.getConnection(run.connection_id!)!;
    originals.set(title, { agentId: run.paseo_agent_id, serverId: connection.server_id, generation: connection.endpoint_generation });
  }

  async function listed() {
    const response = await request("GET", "/api/tasks");
    expect(response.status).toBe(200);
    return (await response.json() as { tasks: ListedTask[] }).tasks;
  }

  return {
    desk,
    request,
    connectionA,
    connectionB,
    idOf: (title: string) => ids.get(title) ?? "",
    runOf: (title: string) => store.runs.getStageRun(store.tasks.getTask(ids.get(title)!)!.current_run_id!)!,
    byTitle: (tasks: ListedTask[], title: string) => {
      const task = tasks.find((item) => item.title === title);
      if (!task) throw new Error(`missing ${title}`);
      return task;
    },
    listed,
    reset: async (title: string) => {
      const saved = originals.get(title);
      if (!saved) throw new Error(title);
      const id = ids.get(title)!;
      const run = store.runs.getStageRun(store.tasks.getTask(id)!.current_run_id!)!;
      session.state = { status: "connected" };
      const agent = session.agents.find((item) => item.id === saved.agentId);
      if (agent) {
        agent.status = "running";
        agent.activeTurn = null;
        agent.pendingPermissions = [];
        agent.attentionReason = null;
        agent.archivedAt = null;
        agent.requiresAttention = false;
      }
      if (!session.agents.some((item) => item.id === saved.agentId) && agent) session.agents.push(agent);
      session.emitAgents();
      const at = new Date().toISOString();
      store.runs.updateStageRun(run.id, {
        status: "running",
        paseo_agent_id: saved.agentId,
        auto_reject_parked: 0,
        pending_switch_json: null,
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        updated_at: at,
      });
      store.connections.updateConnection(run.connection_id!, {
        server_id: saved.serverId,
        endpoint_generation: saved.generation,
        updated_at: at,
      });
      store.tasks.updateTask(id, { status: "in_progress", workflow_state: "running", updated_at: at });
    },
  };
}
