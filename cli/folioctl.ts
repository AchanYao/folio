import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { closeSync, createReadStream, createWriteStream, fchmodSync, openSync, type WriteStream } from "node:fs";
import { chmod, link, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  CONFIG_HELP_DETAILS,
  bearerToken,
  containsToken,
  createGuardedDeps,
  errorCode,
  httpError,
  loadConfig,
  redact,
  redactJson,
  sink,
  writeOut,
  type CliDeps,
  type CliSink,
  type Config,
} from "./agent-config.js";

export type { CliDeps };

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
};

const UPLOAD_ARGS = "upload <taskId> <filePath> [--filename <name>] [--mime <type>]";
const DOWNLOAD_ARGS = "download <taskId> <attachmentId>";
const HELP_DETAILS = `

upload 把本地文件以流式 multipart/form-data 传到
  POST <baseUrl>/api/agent/v1/tasks/<taskId>/attachments
成功时把服务端 JSON 写到 stdout。

download 流式保存附件。
  -o <path>  写到该路径（父目录必须已存在；原子替换）
  -o -       把原始字节写到 stdout
  省略 -o    按 Content-Disposition 的安全文件名写到当前目录
  --force    省略 -o 时允许覆盖已存在的文件

${CONFIG_HELP_DETAILS}
`;

const COMMAND_NAME = "folio attachment";

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const { safe, secrets } = createGuardedDeps(deps);
  try {
    return await dispatch(argv, safe, secrets);
  } catch (error) {
    safe.stderr.write(`${error instanceof Error ? error.message : "失败"}\n`);
    return 1;
  }
}

async function dispatch(argv: string[], deps: CliDeps, secrets: Set<string>): Promise<number> {
  const [command, ...rest] = argv;
  const help = `用法:\n  ${COMMAND_NAME} ${UPLOAD_ARGS}\n  ${COMMAND_NAME} ${DOWNLOAD_ARGS} [-o|--output <path>] [--force]\n  ${COMMAND_NAME} --help\n${HELP_DETAILS}`;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    deps.stdout.write(help);
    return 0;
  }
  if (command !== "upload" && command !== "download") {
    deps.stderr.write(`不认识的命令：${command}\n${help}`);
    return 1;
  }
  const parsed = parseArgs(rest);
  if (!parsed) {
    deps.stdout.write(help);
    return 0;
  }
  const config = await loadConfig(deps, secrets);
  if (command === "upload") {
    const taskId = parsed.positionals[0];
    const filePath = parsed.positionals[1];
    if (!taskId || !filePath || parsed.positionals.length !== 2) {
      deps.stderr.write(`用法: ${COMMAND_NAME} ${UPLOAD_ARGS}\n`);
      return 1;
    }
    return upload(deps, config, taskId, filePath, {
      filename: typeof parsed.flags.filename === "string" ? parsed.flags.filename : undefined,
      mime: typeof parsed.flags.mime === "string" ? parsed.flags.mime : undefined,
    });
  }
  const taskId = parsed.positionals[0];
  const attachmentId = parsed.positionals[1];
  if (!taskId || !attachmentId || parsed.positionals.length !== 2) {
    deps.stderr.write(`用法: ${COMMAND_NAME} ${DOWNLOAD_ARGS} [-o <path>] [--force]\n`);
    return 1;
  }
  return download(deps, config, taskId, attachmentId, {
    output: typeof parsed.flags.output === "string" ? parsed.flags.output : undefined,
    force: parsed.flags.force === true,
  });
}

function parseArgs(argv: string[]): { positionals: string[]; flags: Record<string, string | true> } | undefined {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const part = argv[index] ?? "";
    if (part === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (part === "--help" || part === "-h") return undefined;
    if (part === "--force") {
      flags.force = true;
      continue;
    }
    if (part === "-o" || part === "--output" || part === "--filename" || part === "--mime") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`缺少 ${part} 的参数。`);
      flags[part === "-o" || part === "--output" ? "output" : part.slice(2)] = value;
      index += 1;
      continue;
    }
    if (part.startsWith("-")) throw new Error(`不认识的参数：${part}`);
    positionals.push(part);
  }
  return { positionals, flags };
}

function endpoint(baseUrl: string, taskId: string, attachmentId?: string): string {
  const url = new URL(baseUrl);
  const prefix = url.pathname.replace(/\/+$/, "");
  const resource = attachmentId
    ? `/api/agent/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`
    : `/api/agent/v1/tasks/${encodeURIComponent(taskId)}/attachments`;
  url.pathname = `${prefix}${resource}`;
  url.hash = "";
  return url.href;
}

async function upload(
  deps: CliDeps,
  config: Config,
  taskId: string,
  filePath: string,
  options: { filename?: string; mime?: string },
): Promise<number> {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      deps.stderr.write(`找不到文件：${filePath}\n`);
      return 1;
    }
    throw error;
  }
  if (!info.isFile()) {
    deps.stderr.write(`不是普通文件：${filePath}\n`);
    return 1;
  }
  const size = info.size;
  if (size === 0) {
    deps.stderr.write("文件是空的。\n");
    return 1;
  }
  const filename = headerValue(options.filename?.trim() || path.basename(filePath), "attachment");
  const inferred = MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? "application/octet-stream";
  const mime = headerValue(options.mime?.trim() || inferred, inferred);
  const boundary = `folioctl${randomBytes(12).toString("hex")}`;
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
  );
  const closing = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Readable.toWeb(multipartBody(preamble, filePath, closing)) as ReadableStream<Uint8Array>;
  const response = await request(deps, endpoint(config.baseUrl, taskId), {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(preamble.length + size + closing.length),
    },
    body,
    duplex: "half",
  });
  const text = await response.text();
  if (response.status !== 201) {
    deps.stderr.write(`${httpError(response.status, text, config.token)}\n`);
    return 1;
  }
  const parsed = attachmentRecord(text);
  if (!parsed || text.includes(config.token) || containsToken(parsed, config.token)) {
    deps.stderr.write("上传响应不是附件记录。\n");
    return 1;
  }
  await writeOut(deps.stdout, text.endsWith("\n") ? text : `${text}\n`);
  return 0;
}

function multipartBody(preamble: Buffer, filePath: string, closing: Buffer): Readable {
  const file = createReadStream(filePath);
  async function* chunks(): AsyncGenerator<Buffer> {
    try {
      yield preamble;
      for await (const chunk of file) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      yield closing;
    } finally {
      file.destroy();
    }
  }
  return Readable.from(chunks());
}

async function download(
  deps: CliDeps,
  config: Config,
  taskId: string,
  attachmentId: string,
  options: { output?: string; force: boolean },
): Promise<number> {
  const say = (message: string): void => {
    deps.stderr.write(`${redact(message, config.token)}\n`);
  };
  const toStdout = options.output === "-";
  const explicit = options.output !== undefined && !toStdout;
  let dest = "";
  if (explicit && options.output) {
    dest = path.resolve(deps.cwd, options.output);
    const parent = await directoryOf(dest);
    if (!parent) {
      say(`目录不存在：${path.dirname(dest)}`);
      return 1;
    }
  } else if (!toStdout) {
    dest = "";
  }
  const response = await openDownload(
    deps,
    endpoint(config.baseUrl, taskId, attachmentId),
    config.token,
  );
  if (!response.ok) {
    const text = await response.text();
    say(httpError(response.status, text, config.token));
    return 1;
  }
  if (response.status !== 200) {
    response.cancel();
    say(`HTTP ${response.status}: 下载不完整。`);
    return 1;
  }
  const expected = declaredBodyLength(response.header("content-range"), response.header("content-length"));
  if (expected === "conflict") {
    response.cancel();
    say(`HTTP ${response.status}: 下载不完整。`);
    return 1;
  }
  const body = response.take();
  if (!body) {
    say(`HTTP ${response.status}: 响应没有正文。`);
    return 1;
  }
  if (!toStdout && !explicit) {
    dest = path.join(deps.cwd, filenameFromDisposition(response.header("content-disposition"), attachmentId));
    if (!options.force && await exists(dest)) {
      say("文件已存在，请传入 -o 或 --force。");
      response.cancel();
      return 1;
    }
  }
  const temp = toStdout
    ? path.join(tmpdir(), `.folioctl-${randomBytes(8).toString("hex")}.part`)
    : path.join(path.dirname(dest), `.folioctl-${randomBytes(8).toString("hex")}.part`);
  let size: number;
  try {
    // 0600 before any byte is visible. Default 0666 becomes 0644 under umask 022 and widens a private file.
    await pipeline(body, privateWriteStream(temp));
    await chmod(temp, 0o600);
    size = (await stat(temp)).size;
  } catch {
    response.cancel();
    await rm(temp, { force: true });
    say(`HTTP ${response.status}: 下载不完整。`);
    return 1;
  }
  if (expected !== null && size !== expected) {
    await rm(temp, { force: true });
    say(`HTTP ${response.status}: 下载不完整。`);
    return 1;
  }
  if (toStdout) {
    try {
      await copyFileToStdout(temp, deps.stdout);
    } catch {
      say("标准输出写入失败。");
      return 1;
    } finally {
      await rm(temp, { force: true });
    }
    return 0;
  }
  try {
    // link fails with EEXIST. rename would replace a file created after the exists() check.
    if (explicit || options.force) {
      await rename(temp, dest);
    } else {
      try {
        await link(temp, dest);
      } catch (error) {
        if (errorCode(error) === "EEXIST") {
          await rm(temp, { force: true });
          say("文件已存在，请传入 -o 或 --force。");
          return 1;
        }
        throw error;
      }
      await rm(temp, { force: true });
    }
    await writeOut(deps.stdout, `${JSON.stringify(redactJson({ attachmentId, path: dest, sizeBytes: size }, config.token))}\n`);
    return 0;
  } catch (error) {
    await rm(temp, { force: true });
    say(error instanceof Error ? error.message : "下载失败。");
    return 1;
  }
}

async function directoryOf(file: string): Promise<boolean> {
  try {
    const info = await stat(path.dirname(file));
    return info.isDirectory();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  const star = header?.match(/filename\*\s*=\s*([^']*)''([^;]+)/i);
  let raw = "";
  if (star && (star[1] === "" || /^utf-8$/i.test(star[1] ?? ""))) {
    try {
      raw = decodeURIComponent((star[2] ?? "").trim());
    } catch {
      raw = "";
    }
  }
  if (!raw) {
    const quoted = header?.match(/filename\s*=\s*"([^"]*)"/i);
    const plain = header?.match(/filename\s*=\s*([^";]+)/i);
    raw = quoted?.[1] ?? plain?.[1]?.trim() ?? "";
  }
  return safeName(raw, fallback);
}

function safeName(raw: string, fallback: string): string {
  const base = path.basename(raw.replaceAll("\0", ""));
  if (base && base !== "." && base !== "..") return base;
  const id = path.basename(fallback.replaceAll("\0", ""));
  if (id && id !== "." && id !== "..") return id;
  return "attachment";
}

async function request(deps: CliDeps, url: string, init: RequestInit & { duplex?: "half" }): Promise<Response> {
  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    return await fetchImpl(url, init);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "网络错误";
    throw new Error(`请求失败：${redact(detail, bearerToken(init))}`, { cause: error });
  }
}

type DownloadBody = {
  ok: boolean;
  status: number;
  header(name: string): string | null;
  text(): Promise<string>;
  take(): Readable | null;
  cancel(): void;
};

async function openDownload(deps: CliDeps, url: string, token: string): Promise<DownloadBody> {
  if (deps.fetchImpl) {
    const response = await request(deps, url, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${token}` } });
    let node: Readable | null = null;
    return {
      ok: response.ok,
      status: response.status,
      header: (name) => response.headers.get(name),
      text: () => response.text(),
      take() {
        if (!response.body) return null;
        node = Readable.fromWeb(response.body as WebReadableStream);
        return node;
      },
      cancel() {
        if (node) node.destroy();
        else void response.body?.cancel().catch(() => undefined);
      },
    };
  }
  return nodeGet(url, token);
}

function nodeGet(url: string, token: string): Promise<DownloadBody> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      reject(new Error("请求失败。"));
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      reject(new Error("请求失败。"));
      return;
    }
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.request(target, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    }, (incoming) => {
      incoming.pause();
      const status = incoming.statusCode ?? 0;
      resolve({
        ok: status >= 200 && status < 300,
        status,
        header(name) {
          const value = incoming.headers[name.toLowerCase()];
          if (Array.isArray(value)) return value[0] ?? null;
          return value ?? null;
        },
        text: () => readIncoming(incoming),
        take: () => incoming,
        cancel() {
          incoming.destroy();
        },
      });
    });
    req.on("error", (error) => {
      reject(new Error(`请求失败：${redact(error.message, token)}`));
    });
    req.end();
  });
}

function readIncoming(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.resume();
  });
}

function attachmentRecord(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("attachment" in parsed)) return null;
  const attachment = parsed.attachment;
  if (!attachment || typeof attachment !== "object") return null;
  if (!("id" in attachment) || typeof attachment.id !== "string" || attachment.id.length === 0) return null;
  if (!("filename" in attachment) || typeof attachment.filename !== "string") return null;
  if (!("sizeBytes" in attachment) || typeof attachment.sizeBytes !== "number") return null;
  if (!("sha256" in attachment) || typeof attachment.sha256 !== "string") return null;
  return parsed;
}

function privateWriteStream(file: string): WriteStream {
  const fd = openSync(file, "wx", 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    return createWriteStream(file, { fd, autoClose: true });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function copyFileToStdout(file: string, stdout: CliSink): Promise<void> {
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength > 0) await writeOut(stdout, buf);
    }
  } catch (error) {
    stream.destroy();
    throw new Error("标准输出写入失败。", { cause: error });
  }
}

function headerValue(value: string, fallback: string): string {
  const cleaned = value.replace(/[\r\n"]/g, "_").trim();
  return cleaned || fallback;
}

export function runAttachmentCommand(argv: string[]): Promise<number> {
  return runCli(argv, {
    env: process.env,
    cwd: process.cwd(),
    homedir: homedir(),
    stdout: sink(process.stdout),
    stderr: sink(process.stderr),
  });
}

function declaredBodyLength(rangeHeader: string | null, lengthHeader: string | null): number | null | "conflict" {
  const total = completeTotal(rangeHeader);
  if (total === "partial") return "conflict";
  const length = contentLengthValue(lengthHeader);
  if (length === "invalid") return "conflict";
  if (total !== null && length !== null && total !== length) return "conflict";
  return total ?? length;
}

function completeTotal(header: string | null): number | null | "partial" {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!match) return "partial";
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return "partial";
  if (start !== 0 || total <= 0 || end !== total - 1) return "partial";
  return total;
}

function contentLengthValue(header: string | null): number | null | "invalid" {
  if (header == null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return "invalid";
  return value;
}
