import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { hasDemoDataSegment } from "../data-dir.js";
import type { FolioSettingsValues } from "../../shared/plugin.js";

export type FolioOptions = {
  dataDir: string;
  port: number;
  browserUrl: string;
  credentialFile: string;
};

export type FolioOptionsResult =
  | { ok: true; options: FolioOptions }
  | { ok: false; message: string };

function configured(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function defaultDataDir(env: NodeJS.ProcessEnv): string {
  return path.join(env.FOLIO_HOME?.trim() || path.join(homedir(), ".folio"), "data");
}

function resolveDataDir(env: NodeJS.ProcessEnv, settings: FolioSettingsValues): { ok: true; dataDir: string } | { ok: false; message: string } {
  const custom = configured(env, "FOLIO_PLUGIN_DATA_DIR") ?? (settings.dataDir.trim() || undefined);
  if (!custom) return { ok: true, dataDir: path.resolve(defaultDataDir(env)) };
  if (!path.isAbsolute(custom)) return { ok: false, message: "数据目录必须是绝对路径。" };
  let dataDir: string;
  try {
    if (!statSync(custom).isDirectory()) return { ok: false, message: `数据目录不是文件夹：${custom}` };
    dataDir = realpathSync.native(custom);
  } catch {
    return { ok: false, message: `数据目录不存在：${custom}。Folio 不会自动创建自定义目录。` };
  }
  if (hasDemoDataSegment(dataDir)) {
    return { ok: false, message: "日常站点不能使用带 demo 的数据目录。请选择其他目录。" };
  }
  return { ok: true, dataDir };
}

function resolvePort(env: NodeJS.ProcessEnv, settings: FolioSettingsValues): { ok: true; port: number } | { ok: false; message: string } {
  const raw = configured(env, "FOLIO_PLUGIN_PORT");
  if (raw === undefined) return { ok: true, port: settings.port };
  if (!/^\d+$/.test(raw)) return { ok: false, message: "FOLIO_PLUGIN_PORT 必须是 1 到 65535 之间的整数。" };
  const port = Number(raw);
  if (port < 1 || port > 65535) return { ok: false, message: "FOLIO_PLUGIN_PORT 必须是 1 到 65535 之间的整数。" };
  return { ok: true, port };
}

function resolveBrowserUrl(env: NodeJS.ProcessEnv, settings: FolioSettingsValues, port: number): { ok: true; browserUrl: string } | { ok: false; message: string } {
  const raw = configured(env, "FOLIO_PLUGIN_BROWSER_URL") ?? (settings.browserUrl.trim() || undefined);
  if (!raw) return { ok: true, browserUrl: `http://127.0.0.1:${port}` };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "浏览器地址不是合法的 URL。" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: "浏览器地址只能是 http:// 或 https://。" };
  }
  if (url.username || url.password) {
    return { ok: false, message: "浏览器地址不能包含用户名或密码。" };
  }
  return { ok: true, browserUrl: url.toString().replace(/\/$/, "") };
}

export function resolveFolioOptions(settings: FolioSettingsValues, env: NodeJS.ProcessEnv = process.env): FolioOptionsResult {
  const data = resolveDataDir(env, settings);
  if (!data.ok) return data;
  const port = resolvePort(env, settings);
  if (!port.ok) return port;
  const browser = resolveBrowserUrl(env, settings, port.port);
  if (!browser.ok) return browser;
  return {
    ok: true,
    options: {
      dataDir: data.dataDir,
      port: port.port,
      browserUrl: browser.browserUrl,
      credentialFile: path.join(data.dataDir, "owner-passphrase.txt"),
    },
  };
}