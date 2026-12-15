import { createHmac, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import type * as NodeNet from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { hasDemoDataSegment } from "../server/data-dir.js";
import { openFolio } from "../server/open.js";
import { dataFingerprint, openSiteControl, readSite, requestSiteControl, siteLog, type SiteState } from "../server/site-instance.js";
import { ensurePrivateWindowsDataDir } from "../server/windows-private.js";

vi.mock("node:net", async (original) => {
  const net = await original<typeof NodeNet>();
  return { ...net, createConnection: vi.fn(net.createConnection) };
});

const token = "3b".repeat(32);

test("Windows runtime metadata accepts a drive path and requires a control token", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-win-state-"));
  const file = path.join(dir, "folio-server.json");
  const state = windowsState(dir);
  try {
    writeFileSync(file, JSON.stringify(state));
    expect(readSite(dir, "win32")).toEqual(state);
    writeFileSync(file, JSON.stringify({ ...state, controlToken: undefined }));
    expect(readSite(dir, "win32")).toBeUndefined();
    writeFileSync(file, JSON.stringify({ ...state, commandHint: "server\\main.ts" }));
    expect(readSite(dir, "win32")).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.runIf(process.platform === "win32")("the named pipe refuses wrong credentials, directory and PID", async () => {
  const state = windowsState(tmpdir());
  const stopped = vi.fn();
  const control = openSiteControl(state, stopped);
  try {
    await control.listening;
    expect(await requestSiteControl({ ...state, controlToken: "4c".repeat(32) }, "stop")).toBe(false);
    expect(await requestSiteControl({ ...state, dataDir: "elsewhere" }, "stop")).toBe(false);
    expect(await requestSiteControl({ ...state, pid: state.pid + 1 }, "stop")).toBe(false);
    expect(stopped).not.toHaveBeenCalled();
    expect(await requestSiteControl(state, "status")).toBe(true);
  } finally {
    control.close();
  }
});

test.runIf(process.platform === "win32")("private site data accepts inherited sensitive files and refuses a reparse point", () => {
  const root = mkdtempSync(path.join(tmpdir(), "folio-win-private-"));
  const directory = path.join(root, "data");
  const outside = path.join(root, "elsewhere");
  const secret = path.join(directory, "secrets.json");
  try {
    ensurePrivateWindowsDataDir(directory, true);
    writeFileSync(secret, "{}");
    ensurePrivateWindowsDataDir(directory, false);
    rmSync(secret);
    mkdirSync(outside);
    symlinkSync(outside, secret, "junction");
    expect(() => ensurePrivateWindowsDataDir(directory, false)).toThrow(/ACL/);
    rmSync(secret);
    for (const name of ["desk.sqlite-wal", "desk.sqlite-shm", "attachments"]) {
      const link = path.join(directory, name);
      symlinkSync(outside, link, "junction");
      expect(() => ensurePrivateWindowsDataDir(directory, false)).toThrow(/ACL/);
      rmSync(link);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a reset control pipe preserves a verified stop receipt, but not an unverified one", async () => {
  const state = windowsState(tmpdir());
  const nonce = "ae".repeat(32);
  for (const verified of [true, false]) {
    const socket = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(), setEncoding: () => socket, destroy: vi.fn(),
      write: () => {
        if (verified) socket.emit("data", `${stopReceipt(state, nonce)}\n`);
        socket.emit("error", new Error("ECONNRESET"));
        socket.emit("close");
      },
    });
    vi.mocked(createConnection).mockImplementationOnce(() => socket as unknown as Socket);
    const requested = requestSiteControl(state, "stop", "win32");
    socket.emit("data", `${nonce}\n`);
    expect(await requested).toBe(verified);
  }
});

test.runIf(process.platform === "win32")("a closed control pipe preserves a verified successful stop receipt", async () => {
  const state = windowsState(tmpdir());
  const nonce = "ae".repeat(32);
  const server = createServer((socket) => {
    socket.write(`${nonce}\n`);
    socket.once("data", () => socket.write(`${stopReceipt(state, nonce)}\n`, () => socket.destroy()));
  });
  try {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once("error", reject);
    server.listen(`\\\\.\\pipe\\folio-control-${state.instanceId}`, resolve);
    await promise;
    expect(await requestSiteControl(state, "stop")).toBe(true);
  } finally { server.close(); }
});

test.runIf(process.platform === "win32")("source start cannot write a daily database through a case-variant demo directory", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "folio-win-demo-"));
  const demo = path.join(dir, "Demo");
  try {
    expect(() => openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: demo })).toThrow(/demo/);
    expect(existsSync(path.join(demo, "desk.sqlite"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Windows demo data aliases are refused without changing POSIX case matching", () => {
  expect(hasDemoDataSegment("C:\\data\\DeMo\\local", "win32")).toBe(true);
  expect(hasDemoDataSegment("C:/data/Demo. /local", "win32")).toBe(true);
  expect(hasDemoDataSegment("C:\\data\\Demonstration", "win32")).toBe(false);
  expect(hasDemoDataSegment("/data/Demo/local", "linux")).toBe(false);
});

function windowsState(dataDir: string): SiteState {
  return { dataDir, pid: process.pid, host: "127.0.0.1", port: 47321,
    instanceId: randomUUID(), startedAt: new Date().toISOString(),
    commandHint: "C:\\Folio #1\\server\\main.ts", logFile: siteLog(dataDir), controlToken: token };
}

function stopReceipt(state: SiteState, nonce: string): string {
  return createHmac("sha256", Buffer.from(token, "hex"))
    .update(`reply stop ${state.instanceId} ${dataFingerprint(state.dataDir)} ${state.pid}\n${nonce}`).digest("hex");
}
