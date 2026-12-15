import { existsSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { FolioStore } from "./store/index.js";

export const ownerHashKey = "owner_hash";
export const sitePassphraseWarning = "[folio] 安全警告：Folio 正在非环回地址监听，且未设置站点口令。能连到工作台的人可能无需认证即可读取和操作数据。请使用 folio passphrase set 设置口令、配置外层认证，或改回环回监听。";

export function isLoopbackListenHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

// Used by local management surfaces; keep status read-only (no startup or migrations).
export function readSitePassphraseStatus(dataDir: string): boolean {
  const file = path.join(dataDir, "desk.sqlite");
  if (!existsSync(file)) return false;
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 3000 });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'settings'").get()) return false;
    return Boolean(db.prepare("SELECT 1 FROM settings WHERE key = ? AND value <> ''").get(ownerHashKey));
  } finally {
    db.close();
  }
}

export function observeSitePassphrase(store: FolioStore, demo: boolean, listenHost?: string): (() => void) | undefined {
  if (demo || !listenHost || isLoopbackListenHost(listenHost)) return;
  let wasProtected = true;
  const check = () => {
    const isProtected = Boolean(store.settings.getSetting(ownerHashKey));
    if (wasProtected && !isProtected) console.warn(sitePassphraseWarning);
    wasProtected = isProtected;
  };
  check();
  // The managing CLI writes from another process. Observe while idle as well as under traffic.
  const timer = setInterval(check, 1_000).unref();
  return () => clearInterval(timer);
}
