import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { buildRelayWebSocketUrl, serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import { alreadySent, buildDispatchPrompt, gateDispatch, mapRunResult } from "@shared/dispatch.js";
import { deriveLiveness } from "@shared/liveness.js";
import { FolioStore } from "../server/store/index.js";
import { explainConnectError, scrubExplained } from "../server/paseo/explain.js";
import { resolveConnectionTarget } from "../server/paseo/target.js";
import { allowedRequestHosts, isAcceptedRequestHost, resolveListenHost, validateDaemonUrl } from "../server/url.js";
import { sampleAgent } from "./helpers.js";

const RELAY_KEY = "relay-public-key-DO-NOT-LEAK";

describe("dispatch mapping", () => {
  it("turns a finished runtime into review, not done", () => {
    const mapped = mapRunResult({ status: "idle", error: null, lastMessage: "改完了" });
    expect(mapped.taskStatus).toBe("awaiting_review");
    expect(mapped.dispatchState).toBe("turn_finished");
    expect(mapped.taskStatus).not.toBe("done");
  });

  it("keeps timeout distinct from cancel and done", () => {
    const mapped = mapRunResult({ status: "timeout", error: null, lastMessage: null });
    expect(mapped.taskStatus).toBeNull();
    expect(mapped.dispatchState).toBe("timeout");
    expect(mapped.activity).toContain("没有取消");
  });

  it("blocks on permission and error without approving", () => {
    expect(mapRunResult({ status: "permission", error: "需要读文件", lastMessage: null }).taskStatus).toBe("blocked");
    expect(mapRunResult({ status: "error", error: "provider down", lastMessage: null }).activity).toContain("provider down");
  });

  it("does not treat an already delivered dispatch as retryable", () => {
    expect(alreadySent("running")).toBe(true);
    expect(alreadySent("unknown")).toBe(true);
    expect(alreadySent("send_failed")).toBe(false);
    expect(alreadySent("rejected_busy")).toBe(false);
  });
});

describe("busy and permission gates", () => {
  it("refuses a running agent unless interrupt is explicit", () => {
    const running = sampleAgent({ status: "running", activeTurn: { turnId: "turn_1", startedAt: null } });
    expect(gateDispatch(running, false).ok).toBe(false);
    const allowed = gateDispatch(running, true);
    expect(allowed.ok && allowed.behavior).toBe("interrupt");
  });

  it("never sends while a permission is pending, even if interrupt is requested", () => {
    const waiting = sampleAgent({
      status: "running",
      pendingPermissions: [{ id: "perm_1", name: "bash", kind: "tool", title: "运行命令", description: null }],
    });
    const gate = gateDispatch(waiting, true);
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.state).toBe("rejected_permission");
  });

  it("steers an idle agent instead of using the human default interrupt", () => {
    const gate = gateDispatch(sampleAgent(), false);
    expect(gate.ok && gate.behavior).toBe("steer");
  });
});

describe("liveness", () => {
  it("does not call a disconnected running snapshot live work", () => {
    const view = deriveLiveness({
      connection: "disconnected",
      subscription: "restoring",
      everObserved: true,
      agent: sampleAgent({ status: "running", activeTurn: { turnId: "turn_9", startedAt: null } }),
    });
    expect(view.snapshot).toBe("stale");
    expect(view.execution).toBe("unconfirmed");
  });

  it("keeps a connected running turn distinct from a stale heartbeat", () => {
    const view = deriveLiveness({
      connection: "connected",
      subscription: "healthy",
      everObserved: true,
      agent: sampleAgent({ status: "running", activeTurn: { turnId: "turn_2", startedAt: "2026-11-22T00:00:00.000Z" } }),
    });
    expect(view.snapshot).toBe("live");
    expect(view.execution).toBe("running");
  });

  it("treats a finished turn as attention, not completion", () => {
    const view = deriveLiveness({
      connection: "connected",
      subscription: "healthy",
      everObserved: true,
      agent: sampleAgent({ status: "idle", attentionReason: "finished", requiresAttention: true }),
    });
    expect(view.execution).toBe("finished_turn");
    expect(view.label).toContain("等人处理");
  });

  it("stays empty before any snapshot", () => {
    const view = deriveLiveness({ connection: "idle", subscription: "none", everObserved: false });
    expect(view.snapshot).toBe("none");
    expect(view.execution).toBe("none");
  });
});

describe("daemon url", () => {
  it("keeps the listener on loopback unless a container binds every interface", () => {
    expect(resolveListenHost({})).toEqual({ ok: true, host: "127.0.0.1" });
    expect(resolveListenHost({ DESK_BIND: "localhost" }).ok).toBe(true);
    expect(resolveListenHost({ DESK_BIND: "0.0.0.0" }).ok).toBe(false);
    expect(resolveListenHost({ DESK_BIND: "192.168.1.8", DESK_CONTAINER: "1" }).ok).toBe(false);
    expect(resolveListenHost({ DESK_BIND: "0.0.0.0", DESK_CONTAINER: "1" })).toEqual({ ok: true, host: "0.0.0.0" });
  });

  it("accepts an explicit public hostname and still rejects everything else", () => {
    const allowed = allowedRequestHosts("folio.example.com, *");
    expect(isAcceptedRequestHost("folio.example.com", allowed)).toBe(true);
    expect(isAcceptedRequestHost("Folio.example.com:443", allowed)).toBe(true);
    expect(isAcceptedRequestHost("127.0.0.1:47321", allowed)).toBe(true);
    expect(isAcceptedRequestHost("example.com", allowed)).toBe(false);
    expect(allowed["*"]).toBeUndefined();
  });

  it("accepts a loopback websocket and rejects public or embedded passwords", () => {
    expect(validateDaemonUrl("ws://127.0.0.1:9999/ws").ok).toBe(true);
    const remote = validateDaemonUrl("ws://example.com/ws");
    expect(remote.ok).toBe(false);
    const embedded = validateDaemonUrl("ws://user:secret@127.0.0.1:6767/ws");
    expect(embedded.ok).toBe(false);
    const missing = validateDaemonUrl("ws://127.0.0.1:6767/socket");
    expect(missing.ok).toBe(false);
  });

  it("turns a pairing link into a relay client socket and keeps the key out of the url", () => {
    const offer = {
      v: 2,
      serverId: "srv_laptop_01",
      daemonPublicKeyB64: RELAY_KEY,
      relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      minimumSecurityMode: "protected",
    };
    const link = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
    const resolved = resolveConnectionTarget(`  ${link.slice(0, 40)}\n${link.slice(40)}  `);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.transport !== "relay") throw new Error("expected relay");
    expect(resolved.daemonPublicKeyB64).toBe(RELAY_KEY);
    expect(resolved.minimumSecurityMode).toBe("protected");
    expect(resolved.url).toBe(buildRelayWebSocketUrl({
      endpoint: "relay.paseo.sh:443",
      useTls: true,
      serverId: "srv_laptop_01",
      role: "client",
    }));
    expect(resolved.url).not.toContain(RELAY_KEY);
    expect(resolved.url).toContain("role=client");
  });

  it("pulls a daemon password out of a relay URI", () => {
    const uri = serializeRelayConnectionUri({
      offer: {
        v: 2,
        serverId: "srv_phone",
        daemonPublicKeyB64: RELAY_KEY,
        relay: { endpoint: "127.0.0.1:8787", useTls: false },
      },
      password: "uri-secret-password",
    });
    const resolved = resolveConnectionTarget(uri);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.transport !== "relay") throw new Error("expected relay");
    expect(resolved.password).toBe("uri-secret-password");
    expect(resolved.url.startsWith("ws://127.0.0.1:8787/ws")).toBe(true);
    expect(resolved.url).not.toContain("uri-secret-password");
    expect(resolved.url).not.toContain(RELAY_KEY);
  });

  it("refuses a public daemon socket and a broken offer without echoing the key", () => {
    const remote = resolveConnectionTarget("wss://devbox.example.com/ws");
    expect(remote.ok).toBe(false);
    if (remote.ok) throw new Error("expected rejection");
    expect(remote.message).toContain("中继");
    const broken = resolveConnectionTarget(
      `https://app.paseo.sh/#offer=${Buffer.from(`{"v":2,"daemonPublicKeyB64":"${RELAY_KEY}"}`).toString("base64url")}`,
    );
    expect(broken.ok).toBe(false);
    if (broken.ok) throw new Error("expected rejection");
    expect(`${broken.message} ${broken.hint}`).not.toContain(RELAY_KEY);
  });

  it("adds relay columns when an older database is opened", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-old-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE connections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      watch_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    raw.close();
    const store = new FolioStore(file);
    store.connections.insertConnection({
      id: "con_old",
      name: "旧",
      url: "ws://127.0.0.1:6767/ws",
      transport: "direct",
      relay_security: null,
      watch_enabled: 0,
      inject_folio_mcp: 1, system_prompt: "",
      server_id: null,
      endpoint_generation: 0,
      created_at: "t",
      updated_at: "t",
    });
    expect(store.connections.getConnection("con_old")?.transport).toBe("direct");
    expect(store.connections.getConnection("con_old")?.server_id).toBeNull();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("explains a refused connection without calling it done", () => {
    const explained = explainConnectError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6767"), { code: "ECONNREFUSED" }));
    expect(explained.code).toBe("daemon_unreachable");
    expect(explained.hint).toContain("不一定");
    const scrubbed = scrubExplained(explainConnectError(new Error("bad password hunter2")), "hunter2");
    expect(scrubbed.hint).not.toContain("hunter2");
    const keyError = explainConnectError(new Error("Invalid public key encoding"));
    expect(keyError.code).toBe("relay_key_invalid");
    expect(`${keyError.message} ${keyError.hint}`).not.toContain(RELAY_KEY);
  });
});

describe("prompt and adapter source", () => {
  it("wraps the manual dispatch in English without translating task fields or exposing credentials", () => {
    const input = {
      taskId: "tsk_1",
      title: "修登录",
      projectName: "项目 Folio",
      description: "看会话\nKeep this line.",
      nextAction: "补测试 Regression",
      acceptanceCriteria: "人点通过",
      apiBase: "http://127.0.0.1:47321/api/agent/v1",
    };
    let wrapper = buildDispatchPrompt(input);
    for (const raw of [input.title, input.projectName, input.description, input.nextAction, input.acceptanceCriteria]) {
      expect(wrapper).toContain(raw);
      wrapper = wrapper.replace(raw, "");
    }
    expect(wrapper).not.toMatch(/\p{Script=Han}/u);
    expect(wrapper).toContain(`Task ID: ${input.taskId}`);
    expect(wrapper).toContain(input.apiBase);
    expect(wrapper).toMatch(/Do not request or guess.*mark.*done/);
    expect(wrapper).toMatch(/permission requests.*Paseo.*human/i);
    expect(wrapper).not.toMatch(/password|passphrase|desk_|folio_run_/i);
    const empty = buildDispatchPrompt({ ...input, description: "", nextAction: "", acceptanceCriteria: "" });
    expect(empty.match(/^None$/gm)).toHaveLength(3);
  });

  it("does not call permission approval or internal SDK paths", () => {
    const source = readFileSync(new URL("../server/paseo/official.ts", import.meta.url), "utf8");
    const catalogSource = readFileSync(new URL("../server/paseo/catalog-profiles.ts", import.meta.url), "utf8");
    expect(source).not.toContain(".respondToPermission");
    expect(source).not.toContain("respondToPermission(");
    expect(source).toContain("activeTurnBehavior");
    expect(source).toContain("agents.create");
    expect(`${source}\n${catalogSource}`).toContain("listAvailable");
    expect(source).toContain("applyAgentConfig");
    expect(source).toContain("setAgentModel");
  });
});
