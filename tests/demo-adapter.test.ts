import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaseoClient } from "@getpaseo/client";
import { tools } from "../cli/mcp-tools.js";
import { openFolio } from "../server/open.js";
import { OfficialSession, officialClientConfig, openLiveSession } from "../server/paseo/official.js";
import { boot, cleanup, login, authed } from "./helpers.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../shared/default-project.js";

const roots: string[] = [];

afterEach(async () => {
  while (roots.length) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe("demo isolation", () => {
  it("seeds only the demo directory and leaves the live database empty", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-split-"));
    roots.push(root);
    const live = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
    const demo = openFolio({ DESK_DEMO: "1", DESK_DATA_DIR: path.join(root, "demo") });
    expect(live.store.tasks.listProjects().map((project) => project.id)).toEqual([DEFAULT_PROJECT_ID]);
    expect(live.store.tasks.listTasks({})).toEqual([]);
    expect(demo.store.tasks.listProjects().map((project) => project.name)).toContain("示例 · 对外账号");
    expect(demo.store.tasks.getProject(DEFAULT_PROJECT_ID)?.name).toBe(DEFAULT_PROJECT_NAME);
    expect(demo.store.tasks.listTasks({ q: "给受信任的客户端签发管理令牌" })).toMatchObject([{ status: "backlog" }]);
    expect(live.store.tasks.listProjects().map((project) => project.id)).toEqual([DEFAULT_PROJECT_ID]);
    expect(demo.demo).toBe(true);
    const auth = await login(demo.app, "demo-owner");
    const runtime = await demo.app.request("http://localhost/api/connections", authed(auth));
    const body = (await runtime.json()) as { connections: unknown[] };
    expect(body.connections).toEqual([]);
    await live.close();
    await demo.close();
  });

  it("folds a real GitHub pull_request webhook into the seeded demo task", async () => {
    const desk = await boot({ demo: true });
    roots.push(desk.root);
    try {
      const auth = await login(desk.app, desk.passphrase);
      const listed = await desk.app.request("http://localhost/api/event-sources", authed(auth));
      expect(listed.status).toBe(200);
      const sources = ((await listed.json()) as { sources: Array<{ id: string; sourceType: string }> }).sources;
      const source = sources.find((item) => item.sourceType === "github");
      if (!source) throw new Error("missing demo github source");
      const secret = "demo-hook-temp";
      const patched = await desk.app.request(`http://localhost/api/event-sources/${source.id}`, authed(auth, {
        method: "PATCH",
        body: JSON.stringify({ webhookSecret: secret }),
      }));
      expect(patched.status).toBe(200);
      const beforeTasks = desk.store.tasks.listTasks({}).length;
      const flow = desk.store.tasks.listTasks({}).find((task) => task.external_ref === "github:github:example/folio#128");
      if (!flow) throw new Error("missing seeded demo task");
      const beforeComments = desk.store.collaboration.listComments(flow.id).length;
      const raw = JSON.stringify({
        action: "synchronize",
        pull_request: {
          number: 128,
          title: "把标准研发流程挂到任务详情上",
          body: "后续提交",
          html_url: "https://github.com/example/folio/pull/128",
          user: { login: "octocat" },
          labels: [{ name: "folio" }],
        },
        repository: { full_name: "example/folio" },
      });
      const response = await desk.app.request(`http://localhost/api/hooks/events/${source.id}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "demo-pr-128-followup",
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`,
        },
        body: raw,
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string; task: { id: string } | null };
      expect(body.status).toBe("processed");
      expect(body.task?.id).toBe(flow.id);
      expect(desk.store.tasks.listTasks({})).toHaveLength(beforeTasks);
      expect(desk.store.collaboration.listComments(flow.id)).toHaveLength(beforeComments + 1);
    } finally {
      await desk.close();
    }
  });

  it("refuses to put demo data in the everyday directory", () => {
    expect(() => openFolio({ DESK_DEMO: "1", DESK_DATA_DIR: path.join(tmpdir(), "desk") })).toThrow(/demo/);
  });
});

describe("official client adapter", () => {
  it("passes steer, message id, and reconnect without approving permission", async () => {
    const sends: Array<unknown> = [];
    const client = {
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({ status: "connected" }),
      agents: {
        list: async () => ({
          entries: [{
            agent: {
              id: "agent_sdk",
              title: "Codex",
              provider: "codex",
              model: "gpt",
              cwd: "/repo",
              status: "idle",
              pendingPermissions: [],
              updatedAt: "2026-11-22T00:00:00.000Z",
            },
          }],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: {
            subscribe() {
              return () => {};
            },
            async release() {},
          },
        }),
        ref: () => ({
          async refresh() {
            return { agent: { id: "agent_sdk", provider: "codex", status: "idle", cwd: "/repo" } };
          },
          async send(_text: string, options: unknown) {
            sends.push(options);
          },
          async waitForFinish() {
            return { status: "permission", error: "needs approval", lastMessage: null, final: null };
          },
          respondToPermission() {
            throw new Error("approved");
          },
        }),
      },
    } as unknown as PaseoClient;
    const session = new OfficialSession(client);
    await session.connect();
    const seen: string[] = [];
    await session.subscribeAgents((agents) => seen.push(...agents.map((agent) => agent.id)), () => {});
    expect(seen).toEqual(["agent_sdk"]);
    await session.send("agent_sdk", "继续", { messageId: "idem_sdk_01", activeTurnBehavior: "steer" });
    expect(sends).toEqual([{ messageId: "idem_sdk_01", activeTurnBehavior: "steer" }]);
    const result = await session.waitForFinish("agent_sdk", 10);
    expect(result.status).toBe("permission");
    await session.close();
  });

  it("configures the official client to reconnect and redacts logger secrets", () => {
    const config = officialClientConfig({
      url: "ws://127.0.0.1:6767/ws",
      password: "super-secret-daemon",
      clientId: "folio-test",
    });
    expect(config.reconnect).toEqual({ enabled: true, baseDelayMs: 400, maxDelayMs: 8_000 });
    expect(config.password).toBe("super-secret-daemon");
    expect(config.url).toBe("ws://127.0.0.1:6767/ws");
    const relay = officialClientConfig({
      url: "wss://relay.paseo.sh:443/ws?serverId=srv&role=client&v=2",
      clientId: "folio-test",
      connectTimeoutMs: 15_000,
      e2ee: { enabled: true, daemonPublicKeyB64: "relay-public-key-DO-NOT-LEAK", minimumMode: "protected" },
    });
    expect(relay.e2ee).toEqual({
      enabled: true,
      daemonPublicKeyB64: "relay-public-key-DO-NOT-LEAK",
      minimumMode: "protected",
    });
    expect(relay.connectTimeoutMs).toBe(15_000);
    expect(relay.reconnect).toEqual({ enabled: true, baseDelayMs: 400, maxDelayMs: 8_000 });
    expect(officialClientConfig({ url: "ws://127.0.0.1:6767/ws", clientId: "probe", reconnect: false }).reconnect.enabled).toBe(false);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    config.logger?.error({ password: "super-secret-daemon" }, "password=super-secret-daemon daemonPublicKeyB64=relay-public-key-DO-NOT-LEAK rejected");
    expect(String(error.mock.calls)).not.toContain("super-secret-daemon");
    expect(String(error.mock.calls)).not.toContain("relay-public-key-DO-NOT-LEAK");
    expect(String(error.mock.calls)).toContain("[redacted]");
    error.mockRestore();
    const session = openLiveSession({ url: "ws://127.0.0.1:6767/ws", clientId: "folio-test" });
    expect(session.getConnectionState().status).toBe("idle");
  });
});

describe("agent tools", () => {
  it("exposes review submission and not a done tool", () => {
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_my_tasks",
      "post_progress",
      "add_artifact",
      "submit_for_review",
    ]);
    expect(tools.map((tool) => tool.name).join(" ")).not.toMatch(/done|accept/);
  });
});

describe("boot cleanup helper", () => {
  it("can close a normal desk", async () => {
    const desk = await boot();
    await desk.close();
    await cleanup(desk.root);
  });
});
