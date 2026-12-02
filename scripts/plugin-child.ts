import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { hasDemoDataSegment } from "../server/data-dir.js";
import { ensurePrivateWindowsDataDir } from "../server/windows-private.js";

function fail(message: string): never {
  console.error(`[folio] ${message}`);
  process.exit(1);
}

const configured = process.env.DESK_DATA_DIR;
if (!configured) fail("数据目录未配置。");
const instance = process.argv[2];
if (!instance?.startsWith("--folio-instance=")) fail("缺少插件实例参数，拒绝启动不受管的站点。");

try {
  ensurePrivateWindowsDataDir(configured, true);
  mkdirSync(configured, { recursive: true, mode: 0o700 });
} catch (error) {
  fail(error instanceof Error ? error.message : "无法创建数据目录。");
}

let dataDir: string;
try {
  dataDir = realpathSync.native(configured);
} catch (error) {
  fail(`无法解析数据目录：${error instanceof Error ? error.message : String(error)}`);
}
if (hasDemoDataSegment(dataDir)) fail("日常站点不能使用带 demo 的数据目录。");

// main.ts accepts the instance only when its data fingerprint matches the canonical directory.
process.env.DESK_DATA_DIR = dataDir;
process.argv[3] = `--folio-data=${createHash("sha256").update(dataDir).digest("hex")}`;

// Static import would execute main.ts before the canonical data directory reaches env and argv.
await import("../server/main.js");