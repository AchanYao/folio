import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

export type WindowsHandle = bigint | null;
type WindowsLibrary = { func: <T>(name: string, result: string, args: string[]) => T };
type WindowsFfi = {
  load: (file: string) => WindowsLibrary;
  alloc: (type: string, length: number) => bigint;
  free: (pointer: bigint) => void;
  decode: (pointer: bigint, type: "void *") => WindowsHandle;
  view: (pointer: bigint, length: number) => ArrayBuffer;
};

export type WindowsNative = {
  ffi: WindowsFfi;
  kernel: WindowsLibrary;
  security: WindowsLibrary;
  close: (handle: bigint) => number;
  current: () => WindowsHandle;
  token: (handle: bigint, access: number, token: Buffer) => number;
  tokenInfo: (handle: bigint, kind: number, memory: WindowsHandle, length: number, received: Buffer) => number;
  equalSid: (a: bigint | Buffer, b: bigint | Buffer) => number;
};

let native: WindowsNative | undefined;

export function windowsNative(): WindowsNative {
  if (native) return native;
  if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64")) {
    throw new Error("Native Windows x64 or arm64 required");
  }
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  if (!/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error("Invalid Windows system directory");
  const ffi = require(process.arch === "x64" ? "@koromix/koffi-win32-x64" : "@koromix/koffi-win32-arm64") as WindowsFfi;
  const folder = path.win32.join(systemRoot, "System32");
  const kernel = ffi.load(path.win32.join(folder, "kernel32.dll"));
  const security = ffi.load(path.win32.join(folder, "advapi32.dll"));
  return native = {
    ffi, kernel, security,
    close: kernel.func("CloseHandle", "int32", ["void *"]),
    current: kernel.func("GetCurrentProcess", "void *", []),
    token: security.func("OpenProcessToken", "int32", ["void *", "uint32", "void *"]),
    tokenInfo: security.func("GetTokenInformation", "int32", ["void *", "int32", "void *", "uint32", "void *"]),
    equalSid: security.func("EqualSid", "int32", ["void *", "void *"]),
  };
}

export function readWindowsUserSid(win: WindowsNative, handle: bigint) {
  const tokenBuffer = Buffer.alloc(8);
  if (!win.token(handle, 8, tokenBuffer)) return; // TOKEN_QUERY
  const token = tokenBuffer.readBigUInt64LE();
  if (!token) return;
  try {
    const size = Buffer.alloc(4);
    win.tokenInfo(token, 1, null, 0, size); // TokenUser
    const length = size.readUInt32LE();
    if (length < 16 || length > 1024) return;
    // TOKEN_USER points into the same allocation. Callers hold it until
    // their last use of the SID and release it with ffi.free(memory).
    const memory = win.ffi.alloc("uint8", length);
    let sid: WindowsHandle = null;
    try {
      if (win.tokenInfo(token, 1, memory, length, size)) sid = win.ffi.decode(memory, "void *");
      if (sid) return { memory, sid };
    } finally { if (!sid) win.ffi.free(memory); }
  } finally { win.close(token); }
}
