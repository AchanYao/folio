import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio } from "../server/open.js";
import { buildRelayPairingLink, resolveConnectionTarget } from "../server/paseo/target.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

async function json<T>(response: Response | Promise<Response>): Promise<T> {
  const res = await response;
  return await res.json() as T;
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

describe("buildRelayPairingLink", () => {
  it("rebuilds standard v2 #offer= links and round-trips cleanly across wss/ws, security, host formats, and base URLs", () => {
    const cases = [
      {
        label: "wss domain protected",
        webBaseUrl: "https://app.paseo.sh",
        url: "wss://relay.paseo.sh:443/ws?serverId=srv_domain_01&role=client&v=1",
        serverId: "srv_domain_01",
        daemonPublicKeyB64: "pubKeyDomainAAA=",
        minimumSecurityMode: "protected" as const,
        expectedBase: "https://app.paseo.sh/#offer=",
        expectedEndpoint: "relay.paseo.sh:443",
        expectedUseTls: true,
        expectedSecurity: "protected" as const,
      },
      {
        label: "ws ipv4 without security mode and trailing slash base",
        webBaseUrl: "https://paseo.internal/web///",
        url: "ws://10.0.0.9:8080/ws?serverId=srv_ipv4_02&role=client&v=1",
        serverId: "srv_ipv4_02",
        daemonPublicKeyB64: "pubKeyIpv4BBB=",
        minimumSecurityMode: null,
        expectedBase: "https://paseo.internal/web/#offer=",
        expectedEndpoint: "10.0.0.9:8080",
        expectedUseTls: false,
        expectedSecurity: undefined,
      },
      {
        label: "wss ipv6 default port",
        webBaseUrl: "https://app.paseo.sh/",
        url: "wss://[2001:db8::1]/ws?serverId=srv_ipv6_03&role=client&v=1",
        serverId: "srv_ipv6_03",
        daemonPublicKeyB64: "pubKeyIpv6CCC=",
        minimumSecurityMode: "protected" as const,
        expectedBase: "https://app.paseo.sh/#offer=",
        expectedEndpoint: "[2001:db8::1]:443",
        expectedUseTls: true,
        expectedSecurity: "protected" as const,
      },
      {
        label: "ws domain default port 80",
        webBaseUrl: "https://paseo.example.com",
        url: "ws://relay.local/ws?serverId=srv_ws80_04&role=client&v=1",
        serverId: "srv_ws80_04",
        daemonPublicKeyB64: "pubKeyWs80DDD=",
        minimumSecurityMode: undefined,
        expectedBase: "https://paseo.example.com/#offer=",
        expectedEndpoint: "relay.local:80",
        expectedUseTls: false,
        expectedSecurity: undefined,
      },
    ];

    for (const tc of cases) {
      const link = buildRelayPairingLink({
        webBaseUrl: tc.webBaseUrl,
        url: tc.url,
        serverId: tc.serverId,
        daemonPublicKeyB64: tc.daemonPublicKeyB64,
        minimumSecurityMode: tc.minimumSecurityMode,
      });
      expect(link, tc.label).not.toBeNull();
      expect(link!.startsWith(tc.expectedBase), tc.label).toBe(true);
      expect(link!, tc.label).not.toContain("password=");

      const parsedOffer = parseConnectionOfferFromUrl(link!);
      expect(parsedOffer, tc.label).toEqual({
        v: 2,
        serverId: tc.serverId,
        daemonPublicKeyB64: tc.daemonPublicKeyB64,
        relay: {
          endpoint: tc.expectedEndpoint,
          useTls: tc.expectedUseTls,
        },
        ...(tc.expectedSecurity ? { minimumSecurityMode: tc.expectedSecurity } : {}),
      });

      const resolved = resolveConnectionTarget(link!);
      expect(resolved.ok, tc.label).toBe(true);
      if (resolved.ok && resolved.transport === "relay") {
        expect(resolved.endpoint, tc.label).toBe(tc.expectedEndpoint);
        expect(resolved.serverId, tc.label).toBe(tc.serverId);
        expect(resolved.daemonPublicKeyB64, tc.label).toBe(tc.daemonPublicKeyB64);
        expect(resolved.minimumSecurityMode, tc.label).toBe(tc.expectedSecurity ?? null);
        expect(resolved.password, tc.label).toBeUndefined();
      } else {
        throw new Error(`Expected relay resolution for ${tc.label}`);
      }
    }
  });

  it("rejects malformed URLs, URLs with credentials, missing serverId/key, or empty webBaseUrl", () => {
    expect(buildRelayPairingLink({
      webBaseUrl: "https://app.paseo.sh",
      url: "https://relay.paseo.sh/ws?serverId=srv&role=client",
      serverId: "srv",
      daemonPublicKeyB64: "key",
    })).toBeNull();
    expect(buildRelayPairingLink({
      webBaseUrl: "https://app.paseo.sh",
      url: "wss://user:pass@relay.paseo.sh:443/ws?serverId=srv&role=client",
      serverId: "srv",
      daemonPublicKeyB64: "key",
    })).toBeNull();
    expect(buildRelayPairingLink({
      webBaseUrl: "https://app.paseo.sh",
      url: "wss://relay.paseo.sh:443/badpath?serverId=srv&role=client",
      serverId: "srv",
      daemonPublicKeyB64: "key",
    })).toBeNull();
    expect(buildRelayPairingLink({
      webBaseUrl: "https://app.paseo.sh",
      url: "wss://relay.paseo.sh:443/ws?serverId=srv&role=client",
      serverId: "  ",
      daemonPublicKeyB64: "key",
    })).toBeNull();
    expect(buildRelayPairingLink({
      webBaseUrl: "https://app.paseo.sh",
      url: "wss://relay.paseo.sh:443/ws?serverId=srv&role=client",
      serverId: "srv",
      daemonPublicKeyB64: "",
    })).toBeNull();
    expect(buildRelayPairingLink({
      webBaseUrl: "  ",
      url: "wss://relay.paseo.sh:443/ws?serverId=srv&role=client",
      serverId: "srv",
      daemonPublicKeyB64: "key",
    })).toBeNull();
  });
});

describe("POST /api/connections/:id/pairing-link", () => {
  async function setupDesk(env: Record<string, string> = {}) {
    const root = await mkdtemp(path.join(tmpdir(), "folio-pairing-link-"));
    const desk = openFolio(
      { DESK_DATA_DIR: path.join(root, "desk"), ...env },
      { opener: () => new FakeSession(), serveClient: false },
    );
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, fixturePassphrase(desk.store));
    return { desk, auth };
  }

  function makeOfferLink(input: {
    serverId: string;
    daemonPublicKeyB64: string;
    endpoint?: string;
    useTls?: boolean;
    minimumSecurityMode?: "protected";
  }) {
    const offer = {
      v: 2,
      serverId: input.serverId,
      daemonPublicKeyB64: input.daemonPublicKeyB64,
      relay: { endpoint: input.endpoint ?? "relay.paseo.sh:443", useTls: input.useTls ?? true },
      ...(input.minimumSecurityMode ? { minimumSecurityMode: input.minimumSecurityMode } : {}),
    };
    return `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
  }

  it("exports a valid #offer= pairing link for an offline relay host without leaking password, with no-store header, and falls back to URL serverId on legacy rows", async () => {
    const { desk, auth } = await setupDesk({ FOLIO_PASEO_WEB_URL: "https://paseo.example.org/app/" });
    const relayKey = "relay-pub-" + "test-key-01";
    const daemonPass = "daemon-pw-" + "do-not-export";
    const linkInput = makeOfferLink({
      serverId: "srv_legacy_01",
      daemonPublicKeyB64: relayKey,
      minimumSecurityMode: "protected",
    });

    const created = await json<{ connection: { id: string } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "离线中继", url: linkInput, password: daemonPass }),
      })),
    );
    const id = created.connection.id;

    // Simulate a legacy row where server_id column is NULL while URL still carries serverId.
    desk.store.connections.updateConnection(id, { server_id: null, updated_at: new Date().toISOString() });

    const res = await desk.app.request(
      `http://localhost/api/connections/${id}/pairing-link`,
      authed(auth, { method: "POST" }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const payload = await res.json() as { pairingLink: string; hasPassword: boolean };
    expect(payload.hasPassword).toBe(true);
    expect(payload.pairingLink.startsWith("https://paseo.example.org/app/#offer=")).toBe(true);
    expect(payload.pairingLink).not.toContain(daemonPass);
    expect(payload.pairingLink).not.toContain("password=");
    expect(parseConnectionOfferFromUrl(payload.pairingLink)).toEqual({
      v: 2,
      serverId: "srv_legacy_01",
      daemonPublicKeyB64: relayKey,
      relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      minimumSecurityMode: "protected",
    });

    // Clear password -> hasPassword becomes false
    await desk.app.request(`http://localhost/api/connections/${id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ password: "" }),
    }));
    const resNoPw = await desk.app.request(
      `http://localhost/api/connections/${id}/pairing-link`,
      authed(auth, { method: "POST" }),
    );
    expect(resNoPw.status).toBe(200);
    expect(resNoPw.headers.get("cache-control")).toBe("no-store");
    const payloadNoPw = await resNoPw.json() as { pairingLink: string; hasPassword: boolean };
    expect(payloadNoPw.hasPassword).toBe(false);
    expect(payloadNoPw.pairingLink).toBe(payload.pairingLink);

    // Ensure regular list, PATCH, Agent REST, and MCP list_connections never leak pairing link, key, or password
    const issued = await json<{ secret: string }>(
      desk.app.request("http://localhost/api/tokens", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "cli" }),
      })),
    );
    const listHuman = await (await desk.app.request("http://localhost/api/connections", authed(auth))).text();
    const listAgent = await (await desk.app.request("http://localhost/api/agent/v1/connections", {
      headers: { authorization: `Bearer ${issued.secret}` },
    })).text();
    const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_connections", arguments: {} },
      }),
    });
    const mcpText = await mcpRes.text();
    for (const surface of [listHuman, listAgent, mcpText]) {
      expect(surface).not.toContain(relayKey);
      expect(surface).not.toContain("#offer=");
      expect(surface).not.toContain(daemonPass);
    }
  });

  it("enforces human session, CSRF, Origin, and refuses admin Bearer tokens", async () => {
    const { desk, auth } = await setupDesk();
    const linkInput = makeOfferLink({ serverId: "srv_auth_01", daemonPublicKeyB64: "pubKeyAuth01=" });
    const created = await json<{ connection: { id: string } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "受保护中继", url: linkInput }),
      })),
    );
    const endpoint = `http://localhost/api/connections/${created.connection.id}/pairing-link`;

    // Unauthenticated
    expect((await desk.app.request(endpoint, { method: "POST" })).status).toBe(401);

    // Admin Bearer token must be rejected
    const issued = await json<{ secret: string }>(
      desk.app.request("http://localhost/api/tokens", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "admin" }),
      })),
    );
    expect((await desk.app.request(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${issued.secret}` },
    })).status).toBe(401);

    // Missing CSRF
    expect((await desk.app.request(endpoint, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost" },
    })).status).toBe(403);

    // Wrong CSRF
    expect((await desk.app.request(endpoint, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "x-desk-csrf": "wrong-csrf" },
    })).status).toBe(403);

    // Wrong Origin
    expect((await desk.app.request(endpoint, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "https://evil.example", "x-desk-csrf": auth.csrf },
    })).status).toBe(403);
  });

  it("returns 404 for unknown hosts and 409 for direct, missing-key, and corrupted relay hosts", async () => {
    const { desk, auth } = await setupDesk();
    expect((await desk.app.request("http://localhost/api/connections/con_missing/pairing-link", authed(auth, { method: "POST" }))).status).toBe(404);

    // Direct host -> 409 relay_only
    const direct = await json<{ connection: { id: string } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "本机直连", url: "ws://127.0.0.1:6767/ws" }),
      })),
    );
    const directRes = await desk.app.request(`http://localhost/api/connections/${direct.connection.id}/pairing-link`, authed(auth, { method: "POST" }));
    expect(directRes.status).toBe(409);
    expect((await directRes.json() as { error: { code: string } }).error.code).toBe("relay_only");

    // Relay host missing key -> 409 relay_key_missing
    const noKeyLink = makeOfferLink({ serverId: "srv_nokey_01", daemonPublicKeyB64: "pubKeyTemp=" });
    const noKey = await json<{ connection: { id: string } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "缺钥匙", url: noKeyLink }),
      })),
    );
    desk.secrets.setDaemonKey(noKey.connection.id, null);
    const noKeyRes = await desk.app.request(`http://localhost/api/connections/${noKey.connection.id}/pairing-link`, authed(auth, { method: "POST" }));
    expect(noKeyRes.status).toBe(409);
    expect((await noKeyRes.json() as { error: { code: string } }).error.code).toBe("relay_key_missing");

    // Corrupted relay URL -> 409 pairing_link_unavailable
    const badLink = makeOfferLink({ serverId: "srv_bad_01", daemonPublicKeyB64: "pubKeyBad=" });
    const bad = await json<{ connection: { id: string } }>(
      desk.app.request("http://localhost/api/connections", authed(auth, {
        method: "POST",
        body: JSON.stringify({ name: "损坏中继", url: badLink }),
      })),
    );
    desk.store.connections.updateConnection(bad.connection.id, { url: "not-a-url", server_id: null, updated_at: new Date().toISOString() });
    const badRes = await desk.app.request(`http://localhost/api/connections/${bad.connection.id}/pairing-link`, authed(auth, { method: "POST" }));
    expect(badRes.status).toBe(409);
    expect((await badRes.json() as { error: { code: string } }).error.code).toBe("pairing_link_unavailable");
  });
});
