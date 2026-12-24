import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isTokenExpired, TOKEN_PERMISSIONS, TOKEN_PRESETS } from "../shared/token-permissions.js";
import { hashToken } from "../server/crypto.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { LocalAttachmentStorage, type AttachmentStorage } from "../server/storage/attachments.js";
import { FolioStore } from "../server/store/index.js";
import { authed, boot, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

function sseClientsActive(desk: OpenedFolio): number {
  const text = desk.store.observability.registry.render();
  const match = /^folio_sse_clients_active\s+(\d+)/m.exec(text);
  return match ? Number(match[1]) : 0;
}

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentReq(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("fine-grained tokens: issuance validation, expiry, SSE, and attachments (AC-4)", () => {
  it("validates POST /api/tokens presets, permissions, expiry bounds, and legacy compatibility", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    // Legacy { name } compatibility -> full 12 permissions, never expires
    const legacyRes = await humanJson(desk, auth, "POST", "/api/tokens", { name: "Legacy Client" });
    expect(legacyRes.status).toBe(201);
    const legacy = await legacyRes.json() as { token: { scope: string; permissions: string[]; expiresAt: string | null; status: string } };
    expect(legacy.token).toMatchObject({
      scope: "admin",
      permissions: [...TOKEN_PERMISSIONS],
      expiresAt: null,
      status: "active",
    });

    // Preset issuance + expiry preset
    const presetRes = await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "Paseo Plugin",
      preset: "paseo_plugin",
      expiresPreset: "30d",
    });
    expect(presetRes.status).toBe(201);
    const presetBody = await presetRes.json() as { token: { scope: string; permissions: string[]; expiresAt: string | null } };
    expect(presetBody.token.scope).toBe("scoped");
    expect(presetBody.token.permissions).toEqual([...TOKEN_PRESETS.paseo_plugin]);
    expect(presetBody.token.expiresAt).toMatch(/Z$/);

    // Explicit permissions array deduplicated & canonically ordered
    const explicitRes = await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "Explicit Writer",
      permissions: ["tasks:write", "tasks:read", "tasks:write"],
      expiresPreset: "never",
    });
    expect(explicitRes.status).toBe(201);
    const explicit = await explicitRes.json() as { token: { permissions: string[]; expiresAt: null } };
    expect(explicit.token.permissions).toEqual(["tasks:read", "tasks:write"]);
    expect(explicit.token.expiresAt).toBeNull();

    // Custom UTC ISO-8601 expiresAt within 1d..365d
    const tenDaysLater = new Date(Date.now() + 10 * 86_400_000).toISOString();
    const customExp = await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "Custom Expiry",
      preset: "readonly",
      expiresAt: tenDaysLater,
    });
    expect(customExp.status).toBe(201);

    // Rejection matrix
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["preset + permissions conflict", { name: "Bad1", preset: "readonly", permissions: ["tasks:read"] }],
      ["empty permissions", { name: "Bad2", permissions: [] }],
      ["unknown permission", { name: "Bad3", permissions: ["tasks:hack"] }],
      ["unknown preset", { name: "Bad4", preset: "super_root" }],
      ["expiresPreset + expiresAt conflict", { name: "Bad5", preset: "readonly", expiresPreset: "30d", expiresAt: tenDaysLater }],
      ["non-UTC expiresAt", { name: "Bad6", preset: "readonly", expiresAt: "2027-01-01T00:00:00+08:00" }],
      ["expiresAt too soon (<1d)", { name: "Bad7", preset: "readonly", expiresAt: new Date(Date.now() + 60_000).toISOString() }],
      ["expiresAt too far (>365d)", { name: "Bad8", preset: "readonly", expiresAt: new Date(Date.now() + 400 * 86_400_000).toISOString() }],
      ["deprecated scope task_worker", { name: "Bad9", scope: "task_worker" }],
      ["contradictory scope admin + readonly", { name: "Bad10", scope: "admin", preset: "readonly" }],
      ["contradictory canApproveHumanStages", { name: "Bad11", preset: "readonly", canApproveHumanStages: true }],
    ];
    for (const [label, payload] of badCases) {
      const res = await humanJson(desk, auth, "POST", "/api/tokens", payload);
      expect(res.status, label).toBe(400);
    }
  });

  it("enforces expiry across REST & MCP, disconnects SSE on revoke/expiry without double-decrement, and compensates mid-upload revoke", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    // 1. Expired token returns 401 across REST and MCP, and shows status:"expired" in GET /api/tokens
    const expIssued = await (await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "Will Expire",
      preset: "readonly",
      expiresPreset: "7d",
    })).json() as { secret: string; token: { id: string } };
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    desk.store.db.prepare("UPDATE agent_tokens SET expires_at = ? WHERE id = ?").run(pastIso, expIssued.token.id);

    expect((await agentReq(desk, expIssued.secret, "GET", "/api/agent/v1/token")).status).toBe(401);
    expect((await agentReq(desk, expIssued.secret, "GET", "/api/agent/v1/tasks")).status).toBe(401);
    expect((await agentReq(desk, expIssued.secret, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).status).toBe(401);

    const listed = await (await humanJson(desk, auth, "GET", "/api/tokens")).json() as { tokens: Array<{ id: string; status: string }> };
    expect(listed.tokens.find((t) => t.id === expIssued.token.id)?.status).toBe("expired");

    // 2. Live SSE stream disconnects immediately on DELETE /api/tokens/:id with clean gauge reset
    const baseSseCount = sseClientsActive(desk);
    const sseTok = await (await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "SSE Revoke",
      preset: "readonly",
    })).json() as { secret: string; token: { id: string } };
    const sseRes = await agentReq(desk, sseTok.secret, "GET", "/api/agent/v1/task-events/stream");
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    expect(sseClientsActive(desk)).toBe(baseSseCount + 1);
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(new TextDecoder().decode(firstChunk.value)).toContain(": connected");

    expect((await humanJson(desk, auth, "DELETE", `/api/tokens/${sseTok.token.id}`)).status).toBe(200);
    const revokeEnd = await reader.read();
    expect(revokeEnd.done).toBe(true);
    expect(sseClientsActive(desk)).toBe(baseSseCount);

    // 3. Live SSE stream auto-disconnects when token expires
    const expSseTok = await (await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "SSE Expire",
      preset: "readonly",
      expiresPreset: "7d",
    })).json() as { secret: string; token: { id: string } };
    const soonIso = new Date(Date.now() + 180).toISOString();
    desk.store.db.prepare("UPDATE agent_tokens SET expires_at = ? WHERE id = ?").run(soonIso, expSseTok.token.id);
    const expSseRes = await agentReq(desk, expSseTok.secret, "GET", "/api/agent/v1/task-events/stream");
    expect(expSseRes.status).toBe(200);
    const expReader = expSseRes.body!.getReader();
    expect(sseClientsActive(desk)).toBe(baseSseCount + 1);
    const expInit = await expReader.read();
    expect(expInit.done).toBe(false);
    expect(new TextDecoder().decode(expInit.value)).toContain(": connected");
    const expEnd = await expReader.read();
    expect(expEnd.done).toBe(true);
    expect(sseClientsActive(desk)).toBe(baseSseCount);

    // 4. Streaming attachment upload revoked mid-flight returns 401 and cleans up stored object
    const attRoot = await mkdtemp(path.join(tmpdir(), "folio-fg-att-"));
    const innerStorage = new LocalAttachmentStorage(attRoot);
    const deletedKeys: string[] = [];
    let revokeOnPut: (() => void) | null = null;
    const wrappingStorage: AttachmentStorage = {
      backend: innerStorage.backend,
      objectKey: (taskId, attId) => innerStorage.objectKey(taskId, attId),
      put: async (key, filePath, size, mime) => {
        const result = await innerStorage.put(key, filePath, size, mime);
        revokeOnPut?.();
        return result;
      },
      get: (key) => innerStorage.get(key),
      delete: async (key) => {
        deletedKeys.push(key);
        return innerStorage.delete(key);
      },
    };
    const attDesk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: attRoot }, { opener: () => new FakeSession(), storage: wrappingStorage });
    opened.push({ root: attRoot, close: () => attDesk.close() });
    const attAuth = await login(attDesk.app, fixturePassphrase(attDesk.store));
    const { project } = await (await humanJson(attDesk, attAuth, "POST", "/api/projects", { name: "AttProj" })).json() as { project: { id: string } };
    const { task } = await (await humanJson(attDesk, attAuth, "POST", "/api/tasks", { projectId: project.id, title: "AttTask" })).json() as { task: { id: string } };
    const uploadTok = await (await humanJson(attDesk, attAuth, "POST", "/api/tokens", {
      name: "Uploader",
      permissions: ["tasks:write"],
    })).json() as { secret: string; token: { id: string } };
    revokeOnPut = () => {
      attDesk.store.auth.revokeToken(uploadTok.token.id, new Date().toISOString());
    };

    const form = new FormData();
    form.append("file", new Blob(["hello-attachment"], { type: "text/plain" }), "note.txt");
    const uploadRes = await attDesk.app.request(`http://localhost/api/agent/v1/tasks/${task.id}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${uploadTok.secret}` },
      body: form,
    });
    expect(uploadRes.status).toBe(401);
    expect(attDesk.store.collaboration.listAttachments(task.id)).toHaveLength(0);
    expect(deletedKeys.length).toBe(1);
  });
});

describe("fine-grained tokens: migrations, restart non-escalation, and fail-closed parsing (AC-5)", () => {
  it("preserves scoped + expiring tokens across FolioStore restarts and fails closed on corrupted permissions_json", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-fg-restart-"));
    const first = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => new FakeSession() });
    opened.push({ root, close: () => first.close() });
    const auth = await login(first.app, fixturePassphrase(first.store));

    const scopedRes = await humanJson(first, auth, "POST", "/api/tokens", {
      name: "Scoped Stable",
      preset: "readonly",
      expiresPreset: "30d",
    });
    expect(scopedRes.status).toBe(201);
    const scoped = await scopedRes.json() as { secret: string; token: { id: string; expiresAt: string } };

    // Reopen twice — 003 legacy migration MUST NOT escalate scoped token back to admin!
    opened.pop();
    await first.close();
    const second = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => new FakeSession() });
    opened.push({ root, close: () => second.close() });

    const row = second.store.auth.getToken(scoped.token.id)!;
    expect(row.scope).toBe("scoped");
    expect(row.can_approve_human_stages).toBe(0);
    expect(row.expires_at).toBe(scoped.token.expiresAt);
    expect(JSON.parse(row.permissions_json ?? "[]")).toEqual([...TOKEN_PRESETS.readonly]);

    // Still denied write route after restart
    const writeAfterRestart = await agentReq(second, scoped.secret, "POST", "/api/agent/v1/projects", { name: "Nope" });
    expect(writeAfterRestart.status).toBe(403);

    // Corrupted / empty / unknown permissions_json fails closed with 401
    for (const badJson of ["", "not-json", "[]", '["unknown:perm"]', '{"a":1}', null]) {
      second.store.db.prepare("UPDATE agent_tokens SET permissions_json = ? WHERE id = ?").run(badJson, scoped.token.id);
      const denied = await agentReq(second, scoped.secret, "GET", "/api/agent/v1/token");
      expect(denied.status, `badJson=${String(badJson)}`).toBe(401);
    }

    // B2: Restarting with a corrupted permissions_json = NULL row MUST NOT backfill or escalate back to admin
    second.store.db.prepare("UPDATE agent_tokens SET permissions_json = NULL WHERE id = ?").run(scoped.token.id);
    opened.pop();
    await second.close();
    const third = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => new FakeSession() });
    opened.push({ root, close: () => third.close() });
    const afterNullRestart = third.store.auth.getToken(scoped.token.id)!;
    expect(afterNullRestart.permissions_json).toBeNull();
    expect((await agentReq(third, scoped.secret, "GET", "/api/agent/v1/token")).status).toBe(401);

    // I1: Corrupted empty-string expires_at = "" fails closed as expired
    expect(isTokenExpired("")).toBe(true);
    expect(isTokenExpired(null)).toBe(false);
    third.store.db.prepare("UPDATE agent_tokens SET permissions_json = ?, expires_at = '' WHERE id = ?")
      .run(JSON.stringify(TOKEN_PRESETS.readonly), scoped.token.id);
    expect((await agentReq(third, scoped.secret, "GET", "/api/agent/v1/token")).status).toBe(401);
  });

  it("upgrades a 020/021-era agent_tokens table without permissions_json/expires_at and keeps revoked rows revoked", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-fg-021-"));
    const dbPath = path.join(root, "desk.sqlite");
    const liveSecret = ["desk", "v021", "live", "token", "9999"].join("_");
    const revokedSecret = ["desk", "v021", "revoked", "token", "8888"].join("_");

    const seed = new FolioStore(dbPath);
    try {
      seed.db.exec(`
        DROP TABLE agent_tokens;
        CREATE TABLE agent_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'admin',
          can_approve_human_stages INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
      `);
      seed.db.prepare(`
        INSERT INTO agent_tokens(id, name, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at)
        VALUES (?, ?, ?, ?, 'admin', 1, '2026-01-01T00:00:00.000Z', ?)
      `).run("tok_v021_live", "Old Live", hashToken(liveSecret), liveSecret.slice(0, 12), null);
      seed.db.prepare(`
        INSERT INTO agent_tokens(id, name, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at)
        VALUES (?, ?, ?, ?, 'admin', 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')
      `).run("tok_v021_rev", "Old Revoked", hashToken(revokedSecret), revokedSecret.slice(0, 12));
    } finally {
      seed.close();
    }

    const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => new FakeSession() });
    opened.push({ root, close: () => desk.close() });

    const liveRow = desk.store.auth.getToken("tok_v021_live")!;
    const revRow = desk.store.auth.getToken("tok_v021_rev")!;
    expect(JSON.parse(liveRow.permissions_json ?? "[]")).toEqual([...TOKEN_PERMISSIONS]);
    expect(liveRow.expires_at).toBeNull();
    expect(liveRow.revoked_at).toBeNull();
    expect(revRow.revoked_at).toBe("2026-02-01T00:00:00.000Z");

    expect((await agentReq(desk, liveSecret, "GET", "/api/agent/v1/token")).status).toBe(200);
    expect((await agentReq(desk, revokedSecret, "GET", "/api/agent/v1/token")).status).toBe(401);
  });
});
