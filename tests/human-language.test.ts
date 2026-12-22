import { afterEach, expect, it } from "vitest";
import path from "node:path";
import { createApp } from "../server/app.js";
import { httpError } from "../server/errors.js";
import { errorBody, requestLanguage } from "../server/i18n.js";
import type { OpenedFolio } from "../server/open.js";
import { createAttachmentStorage } from "../server/storage/attachments.js";
import { allowedRequestHosts } from "../server/url.js";
import { authed, boot, cleanup, login } from "./helpers.js";

let desk: (OpenedFolio & { root: string }) | undefined;
afterEach(async () => {
  if (!desk) return;
  await desk.close();
  await cleanup(desk.root);
  desk = undefined;
});

it("negotiates the unbuilt Web entry without changing API language negotiation", async () => {
  desk = await boot();
  const app = createApp({ ...desk, demo: false, dataDirName: "desk", sdkVersion: "test", sdkPin: "test",
    allowedHosts: allowedRequestHosts(undefined), storage: createAttachmentStorage({}, desk.dataDir), paseoWebBaseUrl: "http://localhost",
    serveClient: true, clientDir: path.join(desk.root, "missing-client"),
  });
  const english = "The front end has not been built. Run npm run build first, or use npm run dev.";
  const chinese = "还没有构建前端。先运行 npm run build，或用 npm run dev。";
  for (const [preferences, language, copy] of [
    ["en-US,en;q=0.9", "en", english], ["zh-CN,zh;q=0.9", "zh-CN", chinese],
    ["fr-FR,zh-TW;q=0.8", "zh-CN", chinese], ["de,ja", "en", english], [undefined, "en", english],
    ["en;q=0.5,zh;q=0.8", "zh-CN", chinese], ["zh;q=0,en;q=0.5", "en", english],
    ["zh;q=0.5,en;q=0.5", "zh-CN", chinese], ["en;q=0.5,zh;q=0.5", "en", english],
    ["zh;q=NaN,en;q=0.5", "en", english], ["zh;q=1.5,en;q=0.5", "en", english],
    ["zh;q=0x1,en;q=0.5", "en", english], ["zh;q=1e0,en;q=0.5", "en", english],
    ["zh;q,en;q=0.5", "en", english], ["en;q=0.5000,zh;q=0.4", "zh-CN", chinese],
  ] as const) {
    const headers = new Headers({ "x-folio-language": language === "en" ? "zh-CN" : "en" });
    if (preferences) headers.set("Accept-Language", preferences);
    const response = await app.request("http://localhost/", { headers });
    expect(response.status, preferences).toBe(503);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain\b/);
    expect.soft(response.headers.get("content-language"), preferences).toBe(language);
    expect(response.headers.get("vary")).toBe("Accept-Language");
    expect.soft(await response.text(), preferences).toBe(copy);
  }
  const response = await app.request("http://localhost/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json", "accept-language": "en-US", origin: "http://localhost" },
    body: JSON.stringify({ passphrase: "incorrect preview passphrase" }),
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: {
    code: "bad_passphrase", message: "口令不对。", hint: "请核对口令后重试。",
  } });
});

it("localizes project defaults and MCP-injection validation on creation and update", async () => {
  const opened = desk = await boot();
  const auth = await login(opened.app, opened.passphrase);
  async function send(method: string, url: string, body: unknown, language?: string) {
    return opened.app.request(`http://localhost/api/${url}`, authed(auth, {
      method, body: JSON.stringify(body), headers: language ? { "x-folio-language": language } : undefined,
    }));
  }
  const projectResponse = await send("POST", "projects", { name: "Preview" });
  expect(projectResponse.status).toBe(201);
  const { project } = await projectResponse.json() as { project: { id: string } };
  const connectionResponse = await send("POST", "connections", { name: "Preview host", url: "ws://localhost:6767/ws" });
  expect(connectionResponse.status).toBe(201);
  const { connection } = await connectionResponse.json() as { connection: { id: string } };
  for (const [route, id, fields, label, zh, en] of [
    ["projects", project.id, { name: "Preview" }, "defaultTemplateId", "默认模板需要是文字。", "Default template must be a string."],
    ["projects", project.id, { name: "Preview" }, "defaultConnectionId", "默认连接需要是文字。", "Default connection must be a string."],
    ["connections", connection.id, { name: "Preview host", url: "ws://localhost:6767/ws" }, "injectFolioMcp", "injectFolioMcp需要是布尔值。", "Folio MCP injection must be true or false."],
  ] as const) {
    for (const [method, url] of [["POST", route], ["PATCH", `${route}/${id}`]] as const) {
      for (const language of ["en", "zh-CN", undefined]) {
        const payload = method === "PATCH" && route === "projects" ? { version: 0, ...fields, [label]: 123 } : { ...fields, [label]: 123 };
        const response = await send(method, url, payload, language);
        expect(response.status, `${method} ${label} ${language}`).toBe(400);
        expect(await response.json()).toEqual({ error: {
          code: "bad_field", message: language === "en" ? en : zh,
          ...(language ? { translations: { "zh-CN": { message: zh }, en: { message: en } } } : {}),
        } });
      }
    }
  }
});

it.each(["en", "zh-CN", undefined])("translates the local attachment storage error (%s)", (language) => {
  const error = httpError(500, "storage_write_failed", "attachment.save_failed");
  const en = "Could not save the attachment.";
  expect(errorBody(error, requestLanguage(language))).toEqual({
    code: "storage_write_failed",
    message: language === "en" ? en : "无法保存附件。",
    ...(language ? { translations: { "zh-CN": { message: "无法保存附件。" }, en: { message: en } } } : {}),
  });
});

it("localizes login errors only from the Folio language header", async () => {
  const { app } = desk = await boot();
  for (const [language, message, hint] of [
    ["", "口令不对。", "请核对口令后重试。"],
    ["en-US", "口令不对。", "请核对口令后重试。"],
    ["zh-CN", "口令不对。", "请核对口令后重试。"],
    ["en", "Incorrect passphrase.", "Check the passphrase and try again."],
  ]) {
    const response = await app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", "accept-language": "en", "x-folio-language": language },
      body: JSON.stringify({ passphrase: "incorrect" }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "bad_passphrase", message, hint } });
  }
});

it("localizes task validation and preserves status and code", async () => {
  const opened = await boot();
  desk = opened;
  const { app, passphrase } = opened;
  const auth = await login(app, passphrase);
  const created = await app.request("http://localhost/api/projects", authed(auth, { method: "POST", body: JSON.stringify({ name: "混合 Project" }) }));
  const { project } = await created.json() as { project: { id: string } };
  for (const [language, message] of [["zh-CN", "标题不能为空。"], ["en", "Title cannot be empty."]]) {
    const response = await app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST", headers: { "x-folio-language": language }, body: JSON.stringify({ projectId: project.id, title: "" }),
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_field", message } });
  }
});

type Language = "zh-CN" | "en";
type Localized = { message: string; hint?: string };
type ExplainedBody = { code: string; message: string; hint: string; translations?: Record<Language, Localized> };
type ConnectionRow = {
  id: string;
  transport: string;
  place: string;
  placeText?: Record<Language, string>;
  overviewText?: Record<Language, string>;
  lastError: ExplainedBody | null;
};
type ConnectionsBody = { connections: ConnectionRow[]; suggestedUrl: string };

async function listConnections(app: OpenedFolio["app"], auth: { cookie: string; csrf: string }, language?: string): Promise<ConnectionsBody> {
  const response = await app.request("http://localhost/api/connections", authed(auth, {
    ...(language ? { headers: { "x-folio-language": language } } : {}),
  }));
  expect(response.status).toBe(200);
  return await response.json() as ConnectionsBody;
}

it("localizes host places and the stored lastError for the human hosts view", async () => {
  const opened = await boot();
  desk = opened;
  const { app, passphrase, session } = opened;
  const auth = await login(app, passphrase);
  const daemonKey = "relay-public-key-DO-NOT-LEAK";
  const offer = {
    v: 2,
    serverId: "srv_laptop_01",
    daemonPublicKeyB64: daemonKey,
    relay: { endpoint: "relay.paseo.sh:443", useTls: true },
    minimumSecurityMode: "protected",
  };
  const link = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
  const created = await app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "书桌", url: link, password: "daemon-pass-NOT-LEAK" }),
  }));
  expect(created.status).toBe(201);
  const connection = (await created.json() as { connection: { id: string; place: string } }).connection;
  expect(connection.place).toContain("relay.paseo.sh:443");

  session.failConnect = new Error("401 unauthorized");
  const watched = await app.request(`http://localhost/api/connections/${connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }));
  expect(watched.status).toBe(502);

  const zhHint = "密码只保存在服务器的 secrets 文件里，不会回到浏览器或日志。请核对密码，或确认这个端点是否需要密码。";
  const enHint = "The password is stored only in the server's secrets file and never returns to the browser or logs. Check the password, or confirm whether this endpoint needs one.";
  const en = await listConnections(app, auth, "en");
  const enRow = en.connections.find((row) => row.id === connection.id)!;
  expect(enRow.placeText).toEqual({ "zh-CN": enRow.place, en: "Relay relay.paseo.sh:443 · srv_lapt" });
  expect(enRow.lastError).toEqual({
    code: "auth_rejected",
    message: "The daemon rejected authentication.",
    hint: enHint,
    translations: {
      "zh-CN": { message: "守护进程拒绝了认证。", hint: zhHint },
      en: { message: "The daemon rejected authentication.", hint: enHint },
    },
  });
  expect(enRow.overviewText).toEqual({ "zh-CN": "守护进程拒绝了认证。", en: "The daemon rejected authentication." });
  const enText = JSON.stringify(en);
  expect(enText).not.toContain(daemonKey);
  expect(enText).not.toContain("daemon-pass-NOT-LEAK");

  const legacy = await listConnections(app, auth);
  const legacyRow = legacy.connections.find((row) => row.id === connection.id)!;
  expect(legacyRow.placeText).toBeUndefined();
  expect(legacyRow.overviewText).toBeUndefined();
  expect(legacyRow.lastError).toEqual({ code: "auth_rejected", message: "守护进程拒绝了认证。", hint: zhHint });
  expect(legacyRow.lastError && "translations" in legacyRow.lastError).toBe(false);
  const unsupported = await listConnections(app, auth, "en-US");
  const unsupportedRow = unsupported.connections.find((row) => row.id === connection.id)!;
  expect(unsupportedRow.placeText).toBeUndefined();
  expect(unsupportedRow.overviewText).toBeUndefined();
  expect(unsupportedRow.lastError?.translations).toBeUndefined();

  const zh = await listConnections(app, auth, "zh-CN");
  const zhRow = zh.connections.find((row) => row.id === connection.id)!;
  expect(zhRow.lastError?.message).toBe("守护进程拒绝了认证。");
  expect(zhRow.lastError?.translations?.en.message).toBe("The daemon rejected authentication.");
  expect(zhRow.placeText?.["zh-CN"]).toBe(zhRow.place);
});

it("localizes the test-connection union without changing its status, code, or legacy shape", async () => {
  const opened = await boot();
  desk = opened;
  const { app, passphrase, session } = opened;
  const auth = await login(app, passphrase);
  const created = await app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
  }));
  expect(created.status).toBe(201);
  const id = (await created.json() as { connection: { id: string } }).connection.id;
  const test = (language?: Language) => app.request(`http://localhost/api/connections/${id}/test`, authed(auth, {
    method: "POST",
    ...(language ? { headers: { "x-folio-language": language } } : {}),
  }));

  const zhHint = "密码只保存在服务器的 secrets 文件里，不会回到浏览器或日志。请核对密码，或确认这个端点是否需要密码。";
  const enHint = "The password is stored only in the server's secrets file and never returns to the browser or logs. Check the password, or confirm whether this endpoint needs one.";
  session.failConnect = new Error("401 unauthorized");
  const en = await test("en");
  expect(en.status).toBe(200);
  expect(await en.json()).toEqual({
    ok: false,
    error: {
      code: "auth_rejected",
      message: "The daemon rejected authentication.",
      hint: enHint,
      translations: {
        "zh-CN": { message: "守护进程拒绝了认证。", hint: zhHint },
        en: { message: "The daemon rejected authentication.", hint: enHint },
      },
    },
  });

  const zh = await test("zh-CN");
  expect(zh.status).toBe(200);
  expect(await zh.json()).toEqual({
    ok: false,
    error: {
      code: "auth_rejected",
      message: "守护进程拒绝了认证。",
      hint: zhHint,
      translations: {
        "zh-CN": { message: "守护进程拒绝了认证。", hint: zhHint },
        en: { message: "The daemon rejected authentication.", hint: enHint },
      },
    },
  });

  const legacy = await test();
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toEqual({
    ok: false,
    error: { code: "auth_rejected", message: "守护进程拒绝了认证。", hint: zhHint },
  });

  session.failConnect = new Error("boom Bearer super-secret-token");
  const scrubbed = await test("en");
  expect(scrubbed.status).toBe(200);
  const scrubbedBody = await scrubbed.json() as { ok: boolean; error: ExplainedBody };
  expect(scrubbedBody.error.code).toBe("connect_failed");
  expect(scrubbedBody.error.message).toBe("Connection failed.");
  expect(scrubbedBody.error.translations?.["zh-CN"].message).toBe("连接失败。");
  expect(JSON.stringify(scrubbedBody)).not.toContain("super-secret-token");
  expect(scrubbedBody.error.hint).toBe("boom Bearer [redacted]");
  expect(scrubbedBody.error.translations?.en.hint).toBe("boom Bearer [redacted]");

  session.failConnect = null;
  const success = await test("en");
  expect(success.status).toBe(200);
  expect(await success.json()).toEqual({ ok: true, agentCount: 0, compatWarning: null });
  const legacySuccess = await test();
  expect(await legacySuccess.json()).toEqual({ ok: true, agentCount: 0, compatWarning: null });
});

it("localizes connection validation and token checks the hosts view can trigger", async () => {
  const opened = await boot();
  desk = opened;
  const { app, passphrase } = opened;
  const auth = await login(app, passphrase);
  const badUrl = await app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    headers: { "x-folio-language": "en" },
    body: JSON.stringify({ name: "远端", url: "http://example.com/ws" }),
  }));
  expect(badUrl.status).toBe(400);
  expect(await badUrl.json()).toMatchObject({ error: {
    code: "bad_url",
    message: "Only ws:// or wss:// is accepted.",
    hint: "The official SDK connects to the daemon over WebSocket, with a path ending in /ws.",
    translations: {
      "zh-CN": { message: "只接受 ws:// 或 wss://。" },
      en: { message: "Only ws:// or wss:// is accepted." },
    },
  } });

  const badApproval = await app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    headers: { "x-folio-language": "en" },
    body: JSON.stringify({ name: "工作令牌", canApproveHumanStages: false }),
  }));
  expect(badApproval.status).toBe(400);
  expect(await badApproval.json()).toMatchObject({ error: {
    code: "bad_field",
    message: "Client tokens must be able to pass human-only stages on your behalf.",
    translations: { "zh-CN": { message: "客户端令牌必须能够代过纯人工阶段。" } },
  } });
});
