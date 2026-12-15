import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import type { OpenConfig } from "../server/paseo/official.js";
import { fixturePassphrase, authed, boot, cleanup, FakeSession, login } from "./helpers.js";
import { DEFAULT_PROJECT_NAME } from "../shared/default-project.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("persistence and human-only acceptance", () => {
  it("keeps projects after the store is reopened and does not seed the live database", async () => {
    const first = await boot();
    opened.push(first);
    const auth = await login(first.app, first.passphrase);
    const created = await first.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本地笔记", summary: "跟代理无关的项目" }),
    }));
    expect(created.status).toBe(201);
    opened.pop();
    await first.close();
    const second = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: first.dataDir });
    opened.push({ root: first.root, close: second.close });
    const again = await login(second.app, first.passphrase);
    const listed = await second.app.request("http://localhost/api/projects", authed(again));
    const body = (await listed.json()) as { projects: Array<{ name: string }> };
    expect(body.projects.map((project) => project.name)).toEqual(["本地笔记", DEFAULT_PROJECT_NAME]);
  });

  it("uses User for omitted human task names and does not rewrite an explicit owner", async () => {
    const desk = await boot();
    opened.push(desk);
    let auth = await login(desk.app, desk.passphrase);
    const request = (route: string, method: string, body?: object) => desk.app.request(`http://localhost/api${route}`, authed(auth, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const { project } = await json<{ project: { id: string } }>(request("/projects", "POST", { name: "Task names" }));
    const { template } = await json<{ template: { id: string } }>(request("/templates", "POST", {
      name: "Review gate", stages: [{ name: "Review", kind: "human_only", position: 0 }],
    }));
    expect(await json(request("/profile", "GET"))).toEqual({ humanName: "User" });
    expect((await request("/profile", "PATCH", { name: "   " })).status).toBe(400);
    expect(desk.store.settings.getSetting("human_name")).toBeNull();
    const { task: earlier } = await json<{ task: { id: string } }>(request("/tasks", "POST", {
      projectId: project.id, title: "Earlier task", ownerName: "Earlier Human", reviewerName: "Earlier Human",
    }));
    expect(earlier).toMatchObject({ ownerName: "Earlier Human", reviewerName: "Earlier Human" });
    expect((await request("/auth/logout", "POST")).status).toBe(200);
    expect((await request("/auth/me", "GET")).status).toBe(401);
    auth = await login(desk.app, desk.passphrase);
    expect(await json(request("/auth/me", "GET"))).toMatchObject({ humanName: "User" });

    for (const [title, templateId, start] of [
      ["No template", null, false], ["Save template", template.id, false], ["Start template", template.id, true],
    ] as const) {
      const { task } = await json<{ task: { id: string } }>(request("/tasks", "POST", { projectId: project.id, title, templateId }));
      if (start) expect((await request(`/tasks/${task.id}/start`, "POST", {})).ok).toBe(true);
      expect(await json(request(`/tasks/${task.id}`, "GET"))).toMatchObject({ task: {
        title, templateId, workflowState: start ? "waiting_human" : "idle", ownerName: "User", reviewerName: "User",
      } });
    }
    expect(await json(request(`/tasks/${earlier.id}`, "GET"))).toMatchObject({ task: { ownerName: "Earlier Human", reviewerName: "Earlier Human" } });
  });

  it("rejects agent self-approval and status spoofing", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await json<{ project: { id: string } }>(desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "验收", summary: "" }),
    })));
    const task = await json<{ task: { id: string; status: string } }>(desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        projectId: project.project.id,
        title: "写验收标准",
        acceptanceCriteria: "人点通过",
        status: "backlog",
      }),
    })));
    const issued = await json<{ secret: string }>(desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "记录员" }),
    })));
    const agentHeaders = { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" };
    const progress = await desk.app.request(`http://localhost/api/agent/v1/tasks/${task.task.id}/progress`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ note: "写了一半", nextAction: "补边界", status: "done", role: "human" }),
    });
    expect(progress.status).toBe(403);
    const cleanProgress = await desk.app.request(`http://localhost/api/agent/v1/tasks/${task.task.id}/progress`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ note: "写了一半", nextAction: "补边界" }),
    });
    expect(cleanProgress.status).toBe(200);
    const progressed = (await cleanProgress.json()) as { task: { status: string } };
    expect(progressed.task.status).toBe("in_progress");
    const submit = await desk.app.request(`http://localhost/api/agent/v1/tasks/${task.task.id}/submit`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ note: "请看" }),
    });
    expect(submit.status).toBe(200);
    const submitted = (await submit.json()) as { task: { status: string } };
    expect(submitted.task.status).toBe("awaiting_review");
    const accept = await desk.app.request(`http://localhost/api/agent/v1/tasks/${task.task.id}/accept`, { method: "POST", headers: agentHeaders, body: "{}" });
    const done = await desk.app.request(`http://localhost/api/agent/v1/tasks/${task.task.id}/done`, { method: "POST", headers: agentHeaders, body: "{}" });
    expect(accept.status).toBe(403);
    expect(done.status).toBe(403);
    const spoof = await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ status: "done" }),
    }));
    expect(spoof.status).toBe(403);
    const human = await desk.app.request(`http://localhost/api/tasks/${task.task.id}/accept`, authed(auth, { method: "POST", body: "{}" }));
    expect(human.status).toBe(200);
    const accepted = (await human.json()) as { task: { status: string } };
    expect(accepted.task.status).toBe("done");
    const otherToken = await json<{ secret: string }>(desk.app.request("http://localhost/api/tokens", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "旁观者" }),
    })));
    const globalList = await desk.app.request("http://localhost/api/agent/v1/tasks", { headers: { authorization: `Bearer ${otherToken.secret}` } });
    expect(globalList.status).toBe(200);
    const globalBody = (await globalList.json()) as { tasks: unknown[] };
    expect(globalBody.tasks).toEqual([expect.objectContaining({ id: task.task.id, status: "done" })]);
  });

  it("requires the owner session and csrf, and hides connection secrets", async () => {
    const desk = await boot();
    opened.push(desk);
    const bare = await desk.app.request("http://localhost/api/projects");
    expect(bare.status).toBe(401);
    const auth = await login(desk.app, desk.passphrase);
    const missingCsrf = await desk.app.request("http://localhost/api/projects", {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ name: "不该成功", summary: "" }),
    });
    expect(missingCsrf.status).toBe(403);
    const remote = await desk.app.request("http://example.com/api/meta");
    expect(remote.status).toBe(403);
    const created = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws", password: "super-secret-daemon" }),
    }));
    expect(created.status).toBe(201);
    const text = JSON.stringify(await created.json());
    expect(text).not.toContain("super-secret-daemon");
    expect(text).toContain("hasPassword");
    expect(desk.secrets.get((JSON.parse(text) as { connection: { id: string } }).connection.id)).toBe("super-secret-daemon");
  });

  it("stores a relay pairing key on the server and hands it to the client as e2ee", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-relay-"));
    const seen: OpenConfig[] = [];
    const desk = openFolio(
      { DESK_DATA_DIR: path.join(root, "desk") },
      { opener: (config) => { seen.push(config); return new FakeSession(); } },
    );
    opened.push({ root, close: desk.close });
    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const key = "relay-public-key-DO-NOT-LEAK";
    const offer = {
      v: 2,
      serverId: "srv_laptop_01",
      daemonPublicKeyB64: key,
      relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      minimumSecurityMode: "protected",
    };
    const link = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
    const created = await json<{ connection: { id: string; transport: string; place: string; hasRelayKey: boolean; hasPassword: boolean } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "书桌", url: link, password: "daemon-pass-HIDE" }),
      })),
    );
    const body = JSON.stringify(created);
    expect(body).not.toContain(key);
    expect(body).not.toContain("#offer=");
    expect(body).not.toContain("serverId=");
    expect(body).not.toContain("daemon-pass-HIDE");
    expect(created.connection.transport).toBe("relay");
    expect(created.connection.hasRelayKey).toBe(true);
    expect(created.connection.hasPassword).toBe(true);
    expect(created.connection.place).toContain("relay.paseo.sh:443");
    expect(desk.secrets.get(created.connection.id)).toBe("daemon-pass-HIDE");
    expect(desk.secrets.getDaemonKey(created.connection.id)).toBe(key);
    const stored = desk.store.connections.getConnection(created.connection.id);
    expect(stored?.url).toContain("role=client");
    expect(stored?.url).not.toContain(key);
    const tested = await desk.app.request(`http://localhost/api/connections/${created.connection.id}/test`, authed(auth, { method: "POST" }));
    expect(tested.status).toBe(200);
    expect(seen[0]?.reconnect).toBe(false);
    expect(seen[0]?.e2ee).toEqual({ enabled: true, daemonPublicKeyB64: key, minimumMode: "protected" });
    expect(seen[0]?.password).toBe("daemon-pass-HIDE");
    expect(seen[0]?.url).not.toContain(key);
    const cleared = await json<{ connection: { hasPassword: boolean; hasRelayKey: boolean } }>(
      desk.app.request(`http://localhost/api/connections/${created.connection.id}`, authed(auth, {
        method: "PATCH",
        body: JSON.stringify({ password: "" }),
      })),
    );
    expect(cleared.connection.hasPassword).toBe(false);
    expect(cleared.connection.hasRelayKey).toBe(true);
    expect(desk.secrets.getDaemonKey(created.connection.id)).toBe(key);
    const direct = await json<{ connection: { transport: string; hasRelayKey: boolean } }>(
      desk.app.request(`http://localhost/api/connections/${created.connection.id}`, authed(auth, {
        method: "PATCH",
        body: JSON.stringify({ url: "ws://127.0.0.1:6767/ws" }),
      })),
    );
    expect(direct.connection.transport).toBe("direct");
    expect(direct.connection.hasRelayKey).toBe(false);
    expect(desk.secrets.getDaemonKey(created.connection.id)).toBeUndefined();
  });
});

describe("allowed public host", () => {
  it("serves the tunnel hostname and still refuses other names", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-host-"));
    const desk = openFolio({
      DESK_DEMO: "0",
      DESK_DATA_DIR: path.join(root, "desk"),
      DESK_ALLOWED_HOSTS: "folio.example.com",
    });
    opened.push({ root, close: desk.close });
    const health = await desk.app.request("http://folio.example.com/health", {
      headers: { host: "folio.example.com" },
    });
    expect(health.status).toBe(200);
    const blocked = await desk.app.request("http://example.com/health", {
      headers: { host: "example.com" },
    });
    expect(blocked.status).toBe(403);
    const passphrase = fixturePassphrase(desk.store);
    const loginResponse = await desk.app.request("http://folio.example.com/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://folio.example.com", host: "folio.example.com" },
      body: JSON.stringify({ passphrase }),
    });
    expect(loginResponse.status).toBe(200);
  });

  it("compares scheme and port, and allows only the configured tunnel https origin", async () => {
    const local = await boot();
    opened.push(local);
    const auth = await login(local.app, local.passphrase);
    const otherPort = await writeProject(local.app, auth, "http://127.0.0.1:47321", "http://127.0.0.1:9999", "127.0.0.1:47321");
    expect(otherPort.status).toBe(403);
    const otherScheme = await writeProject(local.app, auth, "http://127.0.0.1:47321", "https://127.0.0.1:47321", "127.0.0.1:47321");
    expect(otherScheme.status).toBe(403);
    const same = await writeProject(local.app, auth, "http://127.0.0.1:47321", "http://127.0.0.1:47321", "127.0.0.1:47321");
    expect(same.status).toBe(201);

    const root = await mkdtemp(path.join(tmpdir(), "folio-origin-"));
    const desk = openFolio({
      DESK_DEMO: "0",
      DESK_DATA_DIR: path.join(root, "desk"),
      DESK_ALLOWED_HOSTS: "folio.example.com",
    });
    opened.push({ root, close: desk.close });
    const passphrase = fixturePassphrase(desk.store);
    const tunnelAuth = await loginOn(desk.app, passphrase, "http://folio.example.com", "https://folio.example.com", "folio.example.com");
    const allowed = await writeProject(desk.app, tunnelAuth, "http://folio.example.com", "https://folio.example.com", "folio.example.com");
    expect(allowed.status).toBe(201);
    const plain = await writeProject(desk.app, tunnelAuth, "http://127.0.0.1:47321", "http://folio.example.com", "folio.example.com");
    expect(plain.status).toBe(403);
    const oddPort = await writeProject(desk.app, tunnelAuth, "http://folio.example.com", "https://folio.example.com:8443", "folio.example.com");
    expect(oddPort.status).toBe(403);
    const plainOnTunnel = await writeProject(desk.app, tunnelAuth, "http://folio.example.com", "http://folio.example.com", "folio.example.com");
    expect(plainOnTunnel.status).toBe(403);
  });
});

function writeProject(
  app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response },
  auth: { cookie: string; csrf: string },
  url: string,
  origin: string,
  host: string,
): Promise<Response> {
  return Promise.resolve(app.request(`${url}/api/projects`, {
    method: "POST",
    headers: {
      cookie: auth.cookie,
      "x-desk-csrf": auth.csrf,
      origin,
      host,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "来源检查" }),
  }));
}

async function loginOn(
  app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response },
  passphrase: string,
  url: string,
  origin: string,
  host: string,
): Promise<{ cookie: string; csrf: string }> {
  const response = await app.request(`${url}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, host },
    body: JSON.stringify({ passphrase }),
  });
  const body = (await response.json()) as { csrf?: string };
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!body.csrf || !cookie) throw new Error("login failed");
  return { cookie, csrf: body.csrf };
}

async function json<T>(response: Promise<Response> | Response): Promise<T> {
  const resolved = await response;
  expect(resolved.ok).toBe(true);
  return resolved.json() as Promise<T>;
}
