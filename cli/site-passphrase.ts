import { existsSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { hashSecret } from "../server/crypto.js";
import { hasDemoDataSegment } from "../server/data-dir.js";
import { FolioStore } from "../server/store/index.js";
import { hasDirectNonLoopbackListener, readSite, requestSiteControl } from "../server/site-instance.js";
import { isLoopbackListenHost, ownerHashKey, readSitePassphraseStatus, sitePassphraseWarning } from "../server/site-passphrase.js";
import { resolveListenHost } from "../server/url.js";
import { ensurePrivateWindowsDataDir } from "../server/windows-private.js";

export async function runPassphraseCommand(args: string[], resolveDataDir: (flag?: string) => string): Promise<void> {
  const [action, ...flags] = args;
  if (action !== "set" && action !== "clear" && action !== "status") {
    throw new Error("请使用 folio passphrase set、clear 或 status。");
  }
  let values;
  try {
    ({ values } = parseArgs({ args: flags, options: { "data-dir": { type: "string" }, stdin: { type: "boolean" } } }));
  } catch {
    // parseArgs errors can include the rejected argument and it may contain a secret.
    throw new Error("参数无效。不要在命令行传入口令；请使用隐藏输入或 --stdin。");
  }
  if (values.stdin && action !== "set") throw new Error("只有 passphrase set 接受 --stdin。");
  let dataDir = resolveDataDir(values["data-dir"]);
  if (process.env.DESK_DEMO === "1" || hasDemoDataSegment(dataDir)) {
    throw new Error("不能管理示例站点口令。");
  }
  if (existsSync(dataDir)) {
    ensurePrivateWindowsDataDir(dataDir, false);
    dataDir = realpathSync(dataDir);
    if (hasDemoDataSegment(dataDir)) throw new Error("不能管理示例站点口令。");
  }
  if (action === "status") {
    console.log(`站点口令：${readSitePassphraseStatus(dataDir) ? "已启用" : "未设置"}。数据目录：${dataDir}`);
    return;
  }

  const hash = action === "set" ? hashSecret(await readPassphrase(values.stdin === true)) : null;
  const file = path.join(dataDir, "desk.sqlite");
  let wasEnabled = false;
  if (hash || existsSync(file)) {
    if (process.platform !== "win32") process.umask(0o077);
    ensurePrivateWindowsDataDir(dataDir, hash !== null);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    dataDir = realpathSync(dataDir);
    if (hasDemoDataSegment(dataDir)) throw new Error("不能管理示例站点口令。");
    const store = new FolioStore(path.join(dataDir, "desk.sqlite"));
    try {
      wasEnabled = store.transaction(() => {
        const enabled = Boolean(store.settings.getSetting(ownerHashKey));
        if (hash) store.settings.setSetting(ownerHashKey, hash);
        else {
          store.db.prepare("DELETE FROM settings WHERE key = ?").run(ownerHashKey);
          store.shares.deleteAllTaskShareLinks();
        }
        store.db.prepare("DELETE FROM sessions").run();
        // Filesystem changes cannot roll back with SQLite. Unlink before commit so
        // a cleanup failure prevents the credential and session changes.
        removeLegacyPassphrase(dataDir);
        return enabled;
      });
    } finally {
      store.close();
    }
  } else {
    removeLegacyPassphrase(dataDir);
  }

  console.log(`站点口令：${hash ? "已启用" : wasEnabled ? "已关闭" : "未设置"}。数据目录：${dataDir}`);
  if (action === "clear") {
    const listen = resolveListenHost(process.env);
    let nonLoopback = (listen.ok && !isLoopbackListenHost(listen.host)) || hasDirectNonLoopbackListener(dataDir);
    if (!nonLoopback) {
      const state = readSite(dataDir);
      nonLoopback = Boolean(state && !isLoopbackListenHost(state.host) && await requestSiteControl(state, "status"));
    }
    if (nonLoopback) console.warn(sitePassphraseWarning);
  }
}

function removeLegacyPassphrase(dataDir: string): void {
  try {
    unlinkSync(path.join(dataDir, "owner-passphrase.txt"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function readPassphrase(fromStdin: boolean): Promise<string> {
  const input = process.stdin;
  let value = "";
  if (!input.isTTY) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        value = line.trim();
        break;
      }
    } finally {
      lines.close();
    }
  } else {
    if (fromStdin) throw new Error("--stdin 需要管道或 stdin 重定向；交互输入请省略 --stdin。");
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const terminal = createInterface({ input, output, terminal: true, historySize: 0 });
    const controller = new AbortController();
    terminal.once("SIGINT", () => controller.abort());
    terminal.once("close", () => controller.abort());
    try {
      process.stderr.write("输入站点口令（不回显）：");
      value = (await terminal.question("", { signal: controller.signal })).trim();
      process.stderr.write("\n再次输入站点口令：");
      const confirmation = (await terminal.question("", { signal: controller.signal })).trim();
      if (value !== confirmation) throw new Error("两次输入的口令不一致。");
    } catch (error) {
      if (controller.signal.aborted) throw new Error("已取消设置站点口令。", { cause: error });
      throw error;
    } finally {
      terminal.close();
      process.stderr.write("\n");
    }
  }
  if (value.length < 1 || value.length > 200) throw new Error("口令长度必须为 1 到 200 个字符。");
  return value;
}
