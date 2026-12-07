import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
  controlToken?: string;
};

export const instanceHeader = "x-folio-instance";
export const instanceFlag = "--folio-instance=";
export const dataFlag = "--folio-data=";
export const instanceIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenPattern = /^[0-9a-f]{64}$/;
export const nonLoopbackLockFile = ".folio-nonloopback.sqlite";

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

export function readSite(dataDir: string, platform = process.platform): SiteState | undefined {
  try {
    const state = JSON.parse(readFileSync(stateFile(dataDir), "utf8")) as SiteState | null;
    if (state && state.dataDir === dataDir && Number.isSafeInteger(state.pid) && state.pid > 1 &&
        ["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(state.host) &&
        Number.isInteger(state.port) && state.port >= 1 && state.port <= 65535 &&
        typeof state.instanceId === "string" && instanceIdPattern.test(state.instanceId) &&
        typeof state.commandHint === "string" &&
        (platform === "win32"
          ? path.win32.isAbsolute(state.commandHint) && state.commandHint.replaceAll("\\", "/").endsWith("/server/main.ts") && hasControlToken(state)
          : path.isAbsolute(state.commandHint) && state.commandHint.endsWith("/server/main.ts")) &&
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
  return tryExclusiveLock(lockFile(dataDir), false);
}

// A direct listener is not a CLI-managed process. Hold only a read lock on a
// separate file so multiple direct readers can coexist, and let SQLite/OS release
// it on exit. Never unlink the file (holders may still be using its inode).
export function trackDirectNonLoopback(dataDir: string): () => void {
  const lock = new Database(path.join(dataDir, nonLoopbackLockFile), { timeout: 3000 });
  try {
    lock.exec("BEGIN; SELECT name FROM sqlite_schema LIMIT 1");
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}

export function hasDirectNonLoopbackListener(dataDir: string): boolean {
  const file = path.join(dataDir, nonLoopbackLockFile);
  if (!existsSync(file)) return false;
  const release = tryExclusiveLock(file, true);
  if (!release) return true;
  release();
  return false;
}

function tryExclusiveLock(file: string, fileMustExist: boolean): (() => void) | undefined {
  const lock = new Database(file, { timeout: 0, fileMustExist });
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
  if (process.platform === "win32") return openWindowsControl(state, requestStop);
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

export async function requestSiteControl(state: SiteState, action: SiteAction, platform = process.platform): Promise<boolean> {
  if (platform === "win32") return requestWindowsControl(state, action);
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

function hasControlToken(state: SiteState): state is SiteState & { controlToken: string } {
  return typeof state.controlToken === "string" && tokenPattern.test(state.controlToken);
}

function pipeName(instanceId: string): string {
  return `\\\\.\\pipe\\folio-control-${instanceId}`;
}

function signature(state: SiteState & { controlToken: string }, action: SiteAction, challenge: string, side: "request" | "reply"): string {
  return createHmac("sha256", Buffer.from(state.controlToken, "hex"))
    .update(`${side} ${action} ${controlProof(state)}${challenge}`).digest("hex");
}

function authentic(received: string, expected: string): boolean {
  return tokenPattern.test(received) && timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

function openWindowsControl(state: SiteState, requestStop: () => void): SiteControl {
  if (!hasControlToken(state)) throw new Error("缺少 Windows 实例控制凭据。");
  const server = createServer((socket) => {
    const challenge = randomBytes(32).toString("hex");
    let pending = "";
    socket.setTimeout(1_500, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      if (pending.length > 72) return socket.destroy();
      if (!pending.endsWith("\n")) return;
      const [action, mac] = pending.slice(0, -1).split(" ");
      if ((action !== "status" && action !== "stop") || !mac ||
          pending !== `${action} ${mac}\n` || !authentic(mac, signature(state, action, challenge, "request"))) {
        return socket.destroy();
      }
      socket.removeAllListeners("data");
      const reply = `${signature(state, action, challenge, "reply")}\n`;
      if (action === "status") socket.write(reply);
      else {
        socket.setTimeout(0);
        // Flush the authenticated receipt before shutdown. The peer also waits
        // for this pipe to close at process exit, without ever signalling a PID.
        socket.write(reply, requestStop);
      }
    });
    socket.write(`${challenge}\n`);
  });
  const listening = once(server, "listening");
  server.listen(pipeName(state.instanceId));
  return { listening, close: () => { server.close(); } };
}

async function requestWindowsControl(state: SiteState, action: SiteAction): Promise<boolean> {
  if (!hasControlToken(state)) return false;
  const socket = createConnection(pipeName(state.instanceId));
  const receipt = Promise.withResolvers<boolean>();
  let challenge: string | undefined;
  let pending = "";
  let accepted = false;
  socket.setTimeout(action === "stop" ? 8_000 : 1_500, () => {
    receipt.resolve(false);
    socket.destroy();
  });
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    pending += chunk;
    if (pending.length > 65) return socket.destroy();
    if (!pending.endsWith("\n")) return;
    if (challenge) {
      if (!authentic(pending.slice(0, -1), signature(state, action, challenge, "reply"))) return socket.destroy();
      accepted = true;
      if (action === "status") receipt.resolve(true);
      return;
    }
    const nonce = pending.slice(0, -1);
    if (!tokenPattern.test(nonce)) return socket.destroy();
    challenge = nonce;
    pending = "";
    socket.write(`${action} ${signature(state, action, nonce, "request")}\n`);
  });
  // Process exit may disconnect a named pipe without a graceful EOF.
  const disconnected = () => receipt.resolve(accepted);
  socket.once("error", disconnected);
  socket.once("end", disconnected);
  socket.once("close", disconnected);
  try { return await receipt.promise; } finally { socket.destroy(); }
}
