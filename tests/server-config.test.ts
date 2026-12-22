import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertStartupRuntime,
  DEFAULT_PORT,
  loadOpenConfig,
  loadStartupConfig,
  readAttachmentConfig,
  SERVER_ENV_CONTRACT,
} from "../server/config.js";
import { openFolio } from "../server/open.js";
import { LocalAttachmentStorage } from "../server/storage/attachments.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = ["super", "secret", "value", "xyz"].join("-");
const opened: string[] = [];

afterEach(() => {
  for (const dir of opened.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("server config contract", () => {
  it("keeps the frozen server names and does not invent CLI aliases", () => {
    expect(Object.keys(SERVER_ENV_CONTRACT)).toEqual([
      "DESK_BIND",
      "DESK_CONTAINER",
      "DESK_PORT",
      "DESK_DEV",
      "DESK_DEMO",
      "DESK_DATA_DIR",
      "DESK_ALLOWED_HOSTS",
      "FOLIO_AGENT_BASE_URL",
      "FOLIO_PASEO_WEB_URL",
      "FOLIO_ATTACHMENT_STORAGE",
      "FOLIO_S3_BUCKET",
      "FOLIO_S3_REGION",
      "FOLIO_S3_ACCESS_KEY_ID",
      "FOLIO_S3_SECRET_ACCESS_KEY",
      "FOLIO_S3_PREFIX",
      "FOLIO_S3_FORCE_PATH_STYLE",
      "FOLIO_S3_ENDPOINT",
      "FOLIO_METRICS_PORT",
      "FOLIO_METRICS_BIND",
      "FOLIO_WEBHOOK_ALLOWED_ORIGINS",
    ]);
    for (const entry of Object.values(SERVER_ENV_CONTRACT)) expect(entry.aliases).toEqual([]);
    expect(loadStartupConfig({ DESK_URL: "1" }).port).toEqual({ ok: true, value: DEFAULT_PORT });
    expect(DEFAULT_PORT).toBe(47321);
  });

  it("applies startup defaults and rejects only the listen port range", () => {
    const defaults = loadStartupConfig({});
    expect(defaults.listen).toEqual({ ok: true, host: "127.0.0.1" });
    expect(defaults.port).toEqual({ ok: true, value: 47321 });
    expect(defaults.dev).toBe(false);
    expect(defaults.rawDataDir).toBeUndefined();
    expect(loadStartupConfig({ DESK_DEV: "1" }).dev).toBe(true);
    expect(loadStartupConfig({ DESK_DEV: "true" }).dev).toBe(false);
    expect(loadStartupConfig({ DESK_DATA_DIR: "" }).rawDataDir).toBe("");
    expect(loadStartupConfig({ DESK_PORT: "1" }).port).toEqual({ ok: true, value: 1 });
    expect(loadStartupConfig({ DESK_PORT: "65535" }).port).toEqual({ ok: true, value: 65535 });
    for (const raw of ["0", "65536", "1.5", "nope", ""]) {
      expect(loadStartupConfig({ DESK_PORT: raw }).port).toEqual({ ok: false, message: "[folio] DESK_PORT 不是有效端口。" });
    }
  });

  it("rejects a public bind unless the container flag allows 0.0.0.0, without throwing on other bad settings", () => {
    const blocked = loadStartupConfig({
      DESK_BIND: "0.0.0.0",
      DESK_PORT: "nope",
      FOLIO_ATTACHMENT_STORAGE: "ftp",
      FOLIO_PASEO_WEB_URL: "not a url",
    });
    expect(blocked.listen).toEqual({
      ok: false,
      message: "[folio] 拒绝监听 0.0.0.0。默认只绑定环回地址。容器要发布端口时设置 DESK_CONTAINER=1，并把宿主端口映射到 127.0.0.1。",
    });
    expect(blocked.port.ok).toBe(false);
    expect(loadStartupConfig({ DESK_BIND: "0.0.0.0", DESK_CONTAINER: "1" }).listen).toEqual({ ok: true, host: "0.0.0.0" });
    expect(loadStartupConfig({ DESK_BIND: "192.168.1.8", DESK_CONTAINER: "1" }).listen.ok).toBe(false);
  });

  it("checks attachment storage before the Paseo web URL and does not echo secrets", () => {
    expect(() => assertStartupRuntime({
      FOLIO_ATTACHMENT_STORAGE: "ftp",
      FOLIO_PASEO_WEB_URL: "not a url",
      FOLIO_S3_SECRET_ACCESS_KEY: SECRET,
    })).toThrow(/local/);
    let message = "";
    try {
      readAttachmentConfig({
        FOLIO_ATTACHMENT_STORAGE: "s3",
        FOLIO_S3_BUCKET: "bucket",
        FOLIO_S3_REGION: "auto",
        FOLIO_S3_ACCESS_KEY_ID: SECRET,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/同时/);
    expect(message).not.toContain(SECRET);
    expect(readAttachmentConfig({})).toEqual({ backend: "local" });
    expect(readAttachmentConfig({
      FOLIO_ATTACHMENT_STORAGE: " s3 ",
      FOLIO_S3_BUCKET: "bucket",
      FOLIO_S3_REGION: "auto",
      FOLIO_S3_PREFIX: "/team/files/",
      FOLIO_S3_FORCE_PATH_STYLE: "true",
      FOLIO_S3_ENDPOINT: " http://127.0.0.1:9000 ",
    })).toEqual({
      backend: "s3",
      s3: {
        bucket: "bucket",
        region: "auto",
        endpoint: "http://127.0.0.1:9000",
        forcePathStyle: true,
        prefix: "team/files",
        accessKeyId: undefined,
        secretAccessKey: undefined,
      },
    });
    let endpointMessage = "";
    try {
      readAttachmentConfig({
        FOLIO_ATTACHMENT_STORAGE: "s3",
        FOLIO_S3_BUCKET: "bucket",
        FOLIO_S3_REGION: "auto",
        FOLIO_S3_ENDPOINT: `http://user:${SECRET}@127.0.0.1:9000`,
      });
    } catch (error) {
      endpointMessage = error instanceof Error ? error.message : String(error);
    }
    expect(endpointMessage).toMatch(/FOLIO_S3_ENDPOINT/);
    expect(endpointMessage).not.toContain(SECRET);
    expect(endpointMessage).not.toContain("user");
  });

  it("opens an instance with port 0, a public bind, and injected storage without startup rejection", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "folio-server-config-"));
    opened.push(dataDir);
    const openedConfig = loadOpenConfig({
      DESK_DEMO: "0",
      DESK_DATA_DIR: dataDir,
      DESK_PORT: "0",
      DESK_BIND: "0.0.0.0",
      FOLIO_AGENT_BASE_URL: "https://agents.example/folio/",
      DESK_ALLOWED_HOSTS: "*, https://evil.example, user@host, spaced host, folio.example.test",
    });
    expect(openedConfig.portText).toBe("0");
    expect(openedConfig.agentBaseUrl).toBe("https://agents.example/folio");
    expect(openedConfig.allowedHosts["*"]).toBeUndefined();
    expect(openedConfig.allowedHosts["folio.example.test"]).toBe(true);
    expect(openedConfig.allowedHosts["127.0.0.1"]).toBe(true);
    expect(openedConfig.allowedHosts.localhost).toBe(true);
    expect(openedConfig.paseoWebBaseUrl).toBe("https://app.paseo.sh");
    expect(loadOpenConfig({}).dataDir).toBe(path.resolve("data", "desk"));
    expect(loadOpenConfig({ DESK_DEMO: "1" }).dataDir).toBe(path.resolve("data", "demo"));
    expect(loadOpenConfig({ FOLIO_AGENT_BASE_URL: "  ", DESK_PORT: "9" }).agentBaseUrl).toBe("http://127.0.0.1:9");
    expect(loadOpenConfig({ DESK_PORT: "0" }).agentBaseUrl).toBe("http://127.0.0.1:0");
    expect(loadOpenConfig({ FOLIO_PASEO_WEB_URL: "https://paseo.example/app/" }).paseoWebBaseUrl).toBe("https://paseo.example/app");
    expect(() => loadOpenConfig({ FOLIO_PASEO_WEB_URL: "https://user:pw@paseo.example" })).toThrow(/用户名或密码/);
    expect(() => openFolio({ DESK_DEMO: "1", DESK_DATA_DIR: path.join(dataDir, "desk") })).toThrow(/demo/);
    expect(() => openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(dataDir, "demo") })).toThrow(/demo/);
    const desk = openFolio({
      DESK_DEMO: "0",
      DESK_DATA_DIR: dataDir,
      DESK_PORT: "0",
      DESK_BIND: "0.0.0.0",
      FOLIO_ATTACHMENT_STORAGE: "s3",
      FOLIO_S3_SECRET_ACCESS_KEY: SECRET,
    }, { storage: new LocalAttachmentStorage(dataDir) });
    expect(desk.demo).toBe(false);
    expect(desk.dataDir).toBe(path.resolve(dataDir));
    await desk.close();
  });
});

describe("server process env lint", () => {
  it("rejects a direct process env read outside the config entry and the Windows DLL loader", async () => {
    const eslint = new ESLint({ cwd: root });
    const files = await eslint.lintFiles([
      "server/main.ts",
      "server/open.ts",
      "server/config.ts",
      "server/windows-native.ts",
      "server/storage/attachments.ts",
    ]);
    for (const result of files) {
      const blocked = result.messages.filter((message) => message.ruleId === "no-restricted-properties");
      expect(blocked, result.filePath).toEqual([]);
    }
    const [violation] = await eslint.lintText("export const leaked = process.env.DESK_PORT;\n", {
      filePath: path.join(root, "server/not-a-config-entry.ts"),
    });
    expect(violation?.messages.some((message) => message.ruleId === "no-restricted-properties")).toBe(true);
  }, 30_000);
});
