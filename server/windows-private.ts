import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { readWindowsUserSid, windowsNative, type WindowsHandle, type WindowsNative } from "./windows-native.js";
import { nonLoopbackLockFile } from "./site-instance.js";

const sensitiveFiles = ["folio-server.json", "folio-server.log", "owner-passphrase.txt", "secrets.json",
  "desk.sqlite", "desk.sqlite-wal", "desk.sqlite-shm", ".folio-runtime.sqlite", nonLoopbackLockFile, "attachments"];
const systemSid = Buffer.from("010100000000000512000000", "hex"); // S-1-5-18
const adminsSid = Buffer.from("01020000000000052000000020020000", "hex"); // S-1-5-32-544
const windowsAclError = "Windows 数据目录或敏感文件的访问权限不安全。请使用当前用户专用的本地 NTFS 目录（例如默认目录），或检查目录及文件的 ACL。";

type AclApi = WindowsNative & {
  create: (file: string, attrs: Buffer) => number;
  open: (file: string, access: number, share: number, attributes: null, creation: number, flags: number, template: null) => WindowsHandle;
  attributes: (handle: bigint, type: number, data: Buffer, length: number) => number;
  getSecurity: (handle: bigint, type: number, information: number, owner: Buffer, group: null, dacl: Buffer, sacl: null, sd: Buffer) => number;
  localFree: (pointer: bigint) => WindowsHandle;
  initDescriptor: (sd: bigint, revision: number) => number;
  setOwner: (sd: bigint, sid: bigint, defaulted: number) => number;
  initAcl: (acl: bigint, size: number, revision: number) => number;
  addAllow: (acl: bigint, revision: number, flags: number, mask: number, sid: bigint | Buffer) => number;
  setDacl: (sd: bigint, present: number, acl: bigint, defaulted: number) => number;
  protect: (sd: bigint, interests: number, value: number) => number;
};
let aclApi: AclApi | undefined;

export function ensurePrivateWindowsDataDir(dir: string, create: boolean): void {
  if (process.platform !== "win32") return;
  const exists = lstatSync(dir, { throwIfNoEntry: false });
  if (!exists && !create) return;
  let valid: boolean;
  try { valid = checkPrivateDirectory(dir, !exists); }
  catch (error) { throw new Error(windowsAclError, { cause: error }); }
  if (!valid) throw new Error(windowsAclError);
}

function checkPrivateDirectory(dir: string, create: boolean): boolean {
  const win = aclApi ??= loadAclApi();
  const current = win.current();
  const user = current && readWindowsUserSid(win, current);
  if (!user) return false;
  try {
    if (create) {
      mkdirSync(path.dirname(dir), { recursive: true });
      if (!createPrivateDirectory(win, dir, user.sid) && !lstatSync(dir, { throwIfNoEntry: false })) return false;
    }
    if (!checkPrivatePath(win, dir, user.sid)) return false;
    for (const name of sensitiveFiles) {
      const file = path.join(dir, name);
      if (lstatSync(file, { throwIfNoEntry: false }) && !checkPrivatePath(win, file, user.sid)) return false;
    }
    return true;
  } finally { win.ffi.free(user.memory); }
}

function createPrivateDirectory(win: AclApi, dir: string, userSid: bigint): boolean {
  // Use an absolute SECURITY_DESCRIPTOR and protected, inheritable Allow
  // ACEs. A process racing us never has its existing ACL overwritten.
  const sd = win.ffi.alloc("uint8", 40);
  try {
    const aclSize = 128; // ACL header and three ACEs, including a maximal user SID.
    const acl = win.ffi.alloc("uint8", aclSize);
    try {
      if (!win.initDescriptor(sd, 1) || !win.setOwner(sd, userSid, 0) || !win.initAcl(acl, aclSize, 2)) return false;
      for (const sid of [userSid, systemSid, adminsSid]) {
        if (!win.addAllow(acl, 2, 3, 0x001f01ff, sid)) return false; // OI | CI, FILE_ALL_ACCESS
      }
      if (!win.setDacl(sd, 1, acl, 0) || !win.protect(sd, 0x1000, 0x1000)) return false;
      const attributes = Buffer.alloc(24); // SECURITY_ATTRIBUTES, 64-bit ABI
      attributes.writeUInt32LE(attributes.length);
      attributes.writeBigUInt64LE(sd, 8);
      return win.create(dir, attributes) !== 0;
    } finally { win.ffi.free(acl); }
  } finally { win.ffi.free(sd); }
}

function checkPrivatePath(win: AclApi, file: string, userSid: bigint): boolean {
  const handle = win.open(file, 0x00020080, 7, null, 3, 0x02200000, null);
  if (!handle || BigInt.asUintN(64, handle) === 0xffffffffffffffffn) return false;
  try {
    // READ_CONTROL | FILE_READ_ATTRIBUTES, full sharing, FILE_FLAG_BACKUP_SEMANTICS and
    // FILE_FLAG_OPEN_REPARSE_POINT. Inspect ACL on this exact handle.
    const attributes = Buffer.alloc(8);
    if (!win.attributes(handle, 9, attributes, attributes.length) || (attributes.readUInt32LE() & 0x400) !== 0) return false;
    const owner = Buffer.alloc(8);
    const dacl = Buffer.alloc(8);
    const descriptor = Buffer.alloc(8);
    const result = win.getSecurity(handle, 1, 5, owner, null, dacl, null, descriptor);
    const sd = descriptor.readBigUInt64LE();
    if (!sd) return false;
    try {
      const acl = dacl.readBigUInt64LE();
      return result === 0 && acl !== 0n && trustedSid(win, owner.readBigUInt64LE(), userSid) && checkDacl(win, acl, userSid);
    } finally { win.localFree(sd); }
  } finally { win.close(handle); }
}

function checkDacl(win: AclApi, address: bigint, userSid: bigint): boolean {
  // GetSecurityInfo owns a Windows-validated security descriptor. Its DACL
  // stays alive while we inspect bounds-checked Allow ACEs and their SIDs.
  const header = Buffer.from(win.ffi.view(address, 8));
  const length = header.readUInt16LE(2);
  if (length < 8 || (header[0] !== 2 && header[0] !== 4)) return false;
  const acl = Buffer.from(win.ffi.view(address, length));
  for (let i = 0, offset = 8; i < header.readUInt16LE(4); i++) {
    if (offset + 8 > length) return false;
    const type = acl[offset];
    const size = acl.readUInt16LE(offset + 2);
    if (size < 8 || size % 4 !== 0 || offset + size > length) return false;
    if (type === 0 || type === 5 || type === 9 || type === 11) {
      let sid = 8;
      if (type === 5 || type === 11) {
        if (size < 12) return false;
        const flags = acl.readUInt32LE(offset + 8);
        if (flags > 3) return false;
        sid = 12 + ((flags & 1) ? 16 : 0) + ((flags & 2) ? 16 : 0);
      }
      if (sid + 8 > size || acl[offset + sid] !== 1) return false;
      const authorities = acl.readUInt8(offset + sid + 1);
      if (authorities > 15 || sid + 8 + authorities * 4 > size ||
          !trustedSid(win, address + BigInt(offset + sid), userSid)) return false;
    } else if (type !== 1 && type !== 6 && type !== 10 && type !== 12) {
      return false; // Do not assume an unfamiliar DACL entry is a denial.
    }
    offset += size;
  }
  return true;
}

function trustedSid(win: AclApi, sid: bigint, userSid: bigint): boolean {
  return sid !== 0n && Boolean(win.equalSid(sid, userSid) || win.equalSid(sid, systemSid) || win.equalSid(sid, adminsSid));
}

function loadAclApi(): AclApi {
  const win = windowsNative();
  const k = win.kernel, s = win.security;
  return {
    ...win,
    create: k.func("CreateDirectoryW", "int32", ["str16", "void *"]),
    open: k.func("CreateFileW", "void *", ["str16", "uint32", "uint32", "void *", "uint32", "uint32", "void *"]),
    attributes: k.func("GetFileInformationByHandleEx", "int32", ["void *", "int32", "void *", "uint32"]),
    getSecurity: s.func("GetSecurityInfo", "uint32", ["void *", "int32", "uint32", "void *", "void *", "void *", "void *", "void *"]),
    localFree: k.func("LocalFree", "void *", ["void *"]),
    initDescriptor: s.func("InitializeSecurityDescriptor", "int32", ["void *", "uint32"]),
    setOwner: s.func("SetSecurityDescriptorOwner", "int32", ["void *", "void *", "int32"]),
    initAcl: s.func("InitializeAcl", "int32", ["void *", "uint32", "uint32"]),
    addAllow: s.func("AddAccessAllowedAceEx", "int32", ["void *", "uint32", "uint32", "uint32", "void *"]),
    setDacl: s.func("SetSecurityDescriptorDacl", "int32", ["void *", "int32", "void *", "int32"]),
    protect: s.func("SetSecurityDescriptorControl", "int32", ["void *", "uint16", "uint16"]),
  };
}
