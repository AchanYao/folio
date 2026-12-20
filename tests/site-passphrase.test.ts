import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { hashSecret } from "../server/crypto.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, login } from "./helpers.js";
import { DEFAULT_PROJECT_NAME } from "../shared/default-project.js";

const origin = "http://localhost";
const fixture = "isolated site fixture";
const next = "replacement site fixture";
let desk: OpenedFolio | undefined;
let root: string | undefined;

afterEach(async () => {
  await desk?.close();
  desk = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function start() {
  root ??= mkdtempSync(path.join(tmpdir(), "folio-site-passphrase-"));
  return desk = openFolio({ DESK_DATA_DIR: root });
}

function cli(args: string[], input?: string) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, ["--import", "tsx", "cli/folio.ts", "passphrase", ...args], {
    env: { ...process.env, DESK_DATA_DIR: root, DESK_DEMO: "0", DESK_BIND: "127.0.0.1" }, encoding: "utf8", input,
  });
  if (error) throw error;
  return { status, output: stdout + stderr };
}

async function anonymousSession(app: OpenedFolio["app"]) {
  const response = await app.request(`${origin}/api/auth/me`);
  expect(response.status).toBe(200);
  const setCookie = response.headers.get("set-cookie")!;
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Strict/i);
  const me = await response.json();
  expect(me.authRequired).toBe(false);
  expect(me.csrf).toEqual(expect.any(String));
  return { cookie: setCookie.split(";")[0]!, csrf: me.csrf as string };
}

test("new daily sites bootstrap only through /auth/me and keep existing request boundaries", async () => {
  const { app, store, dataDir } = start();
  expect(store.settings.getSetting("owner_hash")).toBeNull();
  expect(existsSync(path.join(dataDir, "owner-passphrase.txt"))).toBe(false);
  expect(await (await app.request(`${origin}/api/meta`)).json()).toMatchObject({ authRequired: false });
  expect((await app.request(`${origin}/api/projects`)).status).toBe(401);
  const head = await app.request(`${origin}/api/auth/me`, { method: "HEAD" });
  expect(head.status).toBe(401);
  expect(head.headers.has("set-cookie")).toBe(false);
  expect((await app.request("https://unlisted.example/api/auth/me")).status).toBe(403);
  const auth = await anonymousSession(app);
  const reused = await app.request(`${origin}/api/auth/me`, { headers: { cookie: auth.cookie } });
  expect(reused.headers.has("set-cookie")).toBe(false);
  expect(await reused.json()).toMatchObject({ csrf: auth.csrf, authRequired: false });
  const deniedWrites: HeadersInit[] = [{ cookie: auth.cookie, origin }, { cookie: auth.cookie, origin: "https://wrong.example", "x-desk-csrf": auth.csrf }];
  for (const headers of deniedWrites) {
    expect((await app.request(`${origin}/api/projects`, { method: "POST", headers, body: '{"name":"Example"}' })).status).toBe(403);
  }
  expect((await app.request(`${origin}/api/projects`, authed(auth, { method: "POST", body: '{"name":"Example"}' }))).status).toBe(201);
  expect((await app.request(`${origin}/api/agent/v1/projects`, authed(auth))).status).toBe(401);
  expect((await app.request(`${origin}/api/agent/v1/projects`, { headers: { authorization: "Bearer invalid-fixture-token" } })).status).toBe(401);
  const loginWithoutPassphrase = await app.request(`${origin}/api/auth/login`, { method: "POST", headers: { origin } });
  expect(loginWithoutPassphrase.status).toBe(400);
  expect(await loginWithoutPassphrase.json()).toMatchObject({ error: { code: "auth_not_required" } });
});

test("legacy hash survives a missing file; CLI clear and set invalidate sessions across processes", async () => {
  const initial = start();
  const { dataDir } = initial;
  let { app, store } = initial;
  const hash = hashSecret(fixture);
  store.settings.setSetting("owner_hash", hash);
  const legacyFile = path.join(dataDir, "owner-passphrase.txt");
  writeFileSync(legacyFile, `${fixture}\n`, { mode: 0o600 });
  const legacyAuth = await login(app, fixture);
  expect((await app.request(`${origin}/api/projects`, authed(legacyAuth, { method: "POST", body: '{"name":"Keep me"}' }))).status).toBe(201);
  for (const fileExists of [true, false]) {
    await desk!.close();
    if (!fileExists) unlinkSync(legacyFile);
    ({ app, store } = start());
    expect(store.settings.getSetting("owner_hash")).toBe(hash);
    expect(existsSync(legacyFile)).toBe(fileExists);
    await login(app, fixture);
  }
  writeFileSync(legacyFile, `${fixture}\n`, { mode: 0o600 });
  expect(cli(["status"])).toMatchObject({ status: 0, output: expect.stringContaining("已启用") });
  expect(cli(["clear"]).status).toBe(0);
  expect(store.settings.getSetting("owner_hash")).toBeNull();
  expect(existsSync(legacyFile)).toBe(false);
  expect((await app.request(`${origin}/api/projects`, authed(legacyAuth))).status).toBe(401);
  await anonymousSession(app);
  await desk!.close();
  ({ app, store } = start());
  expect(store.settings.getSetting("owner_hash")).toBeNull();
  expect(existsSync(legacyFile)).toBe(false);
  const anonymous = await anonymousSession(app);
  expect(await (await app.request(`${origin}/api/projects`, authed(anonymous))).json()).toMatchObject({
    projects: [{ name: "Keep me" }, { name: DEFAULT_PROJECT_NAME, isDefault: true }],
  });
  for (const invalid of [" \n", `${"x".repeat(201)}\n`]) {
    expect(cli(["set", "--stdin"], invalid).status).toBe(1);
    expect(store.settings.getSetting("owner_hash")).toBeNull();
  }
  const result = cli(["set", "--stdin"], ` ${next} \r\n`);
  expect(result.status).toBe(0);
  expect(result.output).not.toContain(next);
  expect(result.output).not.toContain("scrypt$");
  expect((await app.request(`${origin}/api/projects`, authed(anonymous))).status).toBe(401);
  expect((await app.request(`${origin}/api/auth/me`)).status).toBe(401);
  await expect(login(app, fixture)).rejects.toThrow();
  await login(app, next);
  await desk!.close();
  ({ app } = start());
  expect((await app.request(`${origin}/api/auth/me`)).status).toBe(401);
  await login(app, next);
}, 25_000);

test("passphrase status does not create data, and rejected arguments and demo paths are not applied", () => {
  root = mkdtempSync(path.join(tmpdir(), "folio-site-passphrase-"));
  const missing = path.join(root, "absent");
  expect(cli(["status", "--data-dir", missing])).toMatchObject({ status: 0, output: expect.stringContaining("未设置") });
  expect(existsSync(missing)).toBe(false);
  const rejected = cli(["set", fixture]);
  expect(rejected.status).toBe(1);
  expect(rejected.output).not.toContain(fixture);
  const demo = path.join(root, "demo");
  expect(cli(["set", "--stdin", "--data-dir", demo], `${fixture}\n`).status).toBe(1);
  expect(existsSync(demo)).toBe(false);
  expect(existsSync(path.join(root, "desk.sqlite"))).toBe(false);
}, 20_000);

test("a demo site still requires its fixed passphrase and writes the demo file", async () => {
  root = mkdtempSync(path.join(tmpdir(), "folio-site-passphrase-"));
  desk = openFolio({ DESK_DEMO: "1", DESK_DATA_DIR: path.join(root, "demo") });
  const { app, dataDir } = desk;
  expect(existsSync(path.join(dataDir, "owner-passphrase.txt"))).toBe(true);
  expect(await (await app.request(`${origin}/api/meta`)).json()).toMatchObject({ demo: true, authRequired: true });
  expect((await app.request(`${origin}/api/auth/me`)).status).toBe(401);
  await expect(login(app, fixture)).rejects.toThrow();
  const auth = await login(app, "demo-owner");
  expect(await (await app.request(`${origin}/api/auth/me`, authed(auth))).json()).toMatchObject({ demo: true, authRequired: true });
});
