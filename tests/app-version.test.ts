import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { handleStdioMessage } from "../cli/mcp.js";
import { readAppVersion } from "../server/version.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

it("reads the single application version from package.json and exposes it on /health, /api/meta, and MCP initialize", async () => {
  expect(readAppVersion()).toBe(packageVersion);

  const desk = await boot({ session: new FakeSession() });
  opened.push(desk);

  const healthRes = await desk.app.request("http://localhost/health");
  expect(healthRes.status).toBe(200);
  const health = await healthRes.json() as { ok: boolean; version?: string; sdk?: string };
  expect(health.ok).toBe(true);
  expect(health.version).toBe(packageVersion);

  const metaRes = await desk.app.request("http://localhost/api/meta");
  expect(metaRes.status).toBe(200);
  const meta = await metaRes.json() as { appVersion?: string; sdkVersion?: string };
  expect(meta.appVersion).toBe(packageVersion);
  expect(meta.sdkVersion).toBeTruthy();

  const auth = await login(desk.app, desk.passphrase);
  const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "version-check" }),
  }));
  expect(tokenRes.status).toBe(201);
  const { secret } = await tokenRes.json() as { secret: string };

  const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
  });
  expect(mcpRes.status).toBe(200);
  const mcpBody = await mcpRes.json() as { result: { serverInfo: { name: string; version: string } } };
  expect(mcpBody.result.serverInfo).toEqual({ name: "folio", version: packageVersion });

  const replies: string[] = [];
  await handleStdioMessage(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    (payload) => replies.push(payload),
    { base: "http://127.0.0.1:47321", token: secret },
  );
  expect(replies).toHaveLength(1);
  const stdioBody = JSON.parse(replies[0]!) as { result: { serverInfo: { name: string; version: string } } };
  expect(stdioBody.result.serverInfo).toEqual({ name: "folio", version: packageVersion });
});
