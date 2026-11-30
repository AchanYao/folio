import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import Database from "better-sqlite3";

export type SiteState = {
  pid: number;
  host: string;
  port: number;
  dataDir: string;
  instanceId: string;
  startedAt: string;
  commandHint: string;
  logFile: string;
};

export const instanceHeader = "x-folio-instance";
export const instanceFlag = "--folio-instance=";
export const dataFlag = "--folio-data=";
export const instanceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function dataFingerprint(dataDir: string): string {
  return createHash("sha256").update(dataDir).digest("hex");
}

export function siteUrl(host: string, port: number): string {
  const address = host === "0.0.0.0" ? "127.0.0.1" : host === "::1" ? "[::1]" : host;
  return `http://${address}:${port}`;
}

export function siteLog(dataDir: string): string {
  return path.join(dataDir, "folio-server.log");
}

function stateFile(dataDir: string): string {
  return path.join(dataDir, "folio-server.json");
}

function lockFile(dataDir: string): string {
  return path.join(dataDir, ".folio-runtime.sqlite");
}

export function hasSiteRuntime(dataDir: string): boolean {
  return existsSync(lockFile(dataDir)) || existsSync(stateFile(dataDir));
}

export function readSite(dataDir: string): SiteState | undefined {
  try {
    const state = JSON.parse(readFileSync(stateFile(dataDir), "utf8")) as SiteState | null;
    if (state && state.dataDir === dataDir && Number.isSafeInteger(state.pid) && state.pid > 1 &&
        ["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(state.host) &&
        Number.isInteger(state.port) && state.port >= 1 && state.port <= 65535 &&
        typeof state.instanceId === "string" && instanceIdPattern.test(state.instanceId) &&
        typeof state.commandHint === "string" && path.isAbsolute(state.commandHint) && state.commandHint.endsWith("/server/main.ts") &&
        state.logFile === siteLog(dataDir)) return state;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function writeSite(state: SiteState): void {
  const file = stateFile(state.dataDir);
  const temp = `${file}.${state.instanceId}`;
  writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function removeSite(dataDir: string): void {
  rmSync(stateFile(dataDir), { force: true });
}

// An OS-backed lock (released on exit even after SIGKILL), separate from desk.sqlite.
// Never unlink the lock file: concurrent openers must lock the same inode.
export function lockSite(dataDir: string): (() => void) | undefined {
  const lock = new Database(lockFile(dataDir), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return () => lock.close();
  } catch (error) {
    lock.close();
    if ((error as NodeJS.ErrnoException).code !== "SQLITE_BUSY") throw error;
  }
}

type SiteAction = "status" | "stop";

export type SiteControl = {
  listening: Promise<unknown[]>;
  close(): void;
};

// Darwin/Linux Unix-socket paths are length-limited; a private directory in
// sticky /tmp keeps the endpoint short even for arbitrarily nested data dirs.
function controlDir(instanceId: string): string {
  return `/tmp/folio-${instanceId}`;
}

function controlProof(state: SiteState): string {
  return `${state.instanceId} ${dataFingerprint(state.dataDir)} ${state.pid}\n`;
}

export function openSiteControl(state: SiteState, requestStop: () => void): SiteControl {
  const dir = controlDir(state.instanceId);
  const proof = controlProof(state);
  const status = `status ${proof}`;
  const stop = `stop ${proof}`;
  mkdirSync(dir, { mode: 0o700 });
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let request = "";
    socket.setTimeout(1_500, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8").on("data", (chunk) => {
      request += chunk;
      if (!status.startsWith(request) && !stop.startsWith(request)) socket.destroy();
    });
    socket.once("end", () => {
      if (request === status) socket.end(proof);
      else if (request === stop) {
        socket.setTimeout(0);
        // Keep the same connection open until this process exits. Never act
        // through a PID that could be reused after the ownership check.
        socket.write(proof);
        requestStop();
      } else socket.destroy();
    });
  });
  const listening = once(server, "listening");
  server.listen(path.join(dir, "control"));
  return {
    listening,
    close() {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function requestSiteControl(state: SiteState, action: SiteAction): Promise<boolean> {
  const dir = controlDir(state.instanceId);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) return false;
  const proof = controlProof(state);
  const socket = createConnection(path.join(dir, "control"));
  const reply = Promise.withResolvers<boolean>();
  const timeout = setTimeout(() => socket.destroy(), action === "stop" ? 8_000 : 1_500);
  let response = "";
  socket.once("connect", () => socket.end(`${action} ${proof}`));
  socket.setEncoding("utf8").on("data", (chunk) => {
    response += chunk;
    if (!proof.startsWith(response)) socket.destroy();
  });
  socket.once("error", () => reply.resolve(false));
  socket.once("end", () => reply.resolve(response === proof));
  socket.once("close", () => reply.resolve(false));
  try { return await reply.promise; } finally { clearTimeout(timeout); }
}
