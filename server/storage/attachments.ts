import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync, mkdirSync, type WriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandOutput,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const INLINE_MIME: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "text/plain": true,
  "application/pdf": true,
};
const BLOCKED_INLINE: Record<string, true> = {
  "text/html": true,
  "image/svg+xml": true,
};

export class AttachmentStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentStorageError";
  }
}

export class AttachmentStorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentStorageConfigError";
  }
}

export class AttachmentBackendError extends Error {
  constructor(message = "无法保存附件。") {
    super(message);
    this.name = "AttachmentBackendError";
  }
}

export type StoredObject = { sha256: string; size: number };

export type AttachmentBody = { stream: Readable; size?: number };

export type AttachmentStorage = {
  readonly backend: "local" | "s3";
  objectKey(taskId: string, attId: string): string;
  put(key: string, tempFilePath: string, size: number, mimeType: string): Promise<StoredObject>;
  get(key: string): Promise<AttachmentBody | null>;
  delete(key: string): Promise<void>;
};

export type S3AttachmentOptions = {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle: boolean;
  prefix: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

export function assertAttachmentStorageEnv(env: NodeJS.ProcessEnv): void {
  readAttachmentConfig(env);
}

export function createAttachmentStorage(env: NodeJS.ProcessEnv, dataDir: string): AttachmentStorage {
  const config = readAttachmentConfig(env);
  if (config.backend === "local") return new LocalAttachmentStorage(dataDir);
  return new S3AttachmentStorage(config.s3);
}

export function rememberAttachmentBackend(
  store: { getSetting(key: string): string | null; setSetting(key: string, value: string): void },
  backend: "local" | "s3",
): void {
  const raw = store.getSetting("attachments.storage");
  let since = new Date().toISOString();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { backend?: string; since?: string };
      if (parsed.backend === backend && parsed.since) since = parsed.since;
    } catch {
      since = new Date().toISOString();
    }
  }
  store.setSetting("attachments.storage", JSON.stringify({ backend, since }));
}

export function attachmentContentHeaders(mime: string, inlineRequested: boolean, filename: string): {
  contentType: string;
  contentDisposition: string;
} {
  const normalized = mime.toLowerCase().split(";")[0]?.trim() || "application/octet-stream";
  const inline = inlineRequested && INLINE_MIME[normalized] === true && BLOCKED_INLINE[normalized] !== true;
  return {
    contentType: normalized,
    contentDisposition: contentDisposition(inline ? "inline" : "attachment", filename),
  };
}

export class LocalAttachmentStorage implements AttachmentStorage {
  readonly backend = "local" as const;

  constructor(private readonly dataDir: string) {}

  objectKey(taskId: string, attId: string): string {
    assertSegment(taskId);
    assertSegment(attId);
    return `${taskId}/${attId}`;
  }

  async put(key: string, tempFilePath: string, size: number, _mimeType: string): Promise<StoredObject> {
    const file = this.fileFor(key);
    const part = `${file}.part`;
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      const saved = await writeHashed(tempFilePath, part, size);
      await rename(part, file);
      return saved;
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
  }

  async get(key: string): Promise<AttachmentBody | null> {
    const file = this.fileFor(key);
    if (!existsSync(file)) return null;
    const info = await stat(file);
    return { stream: createReadStream(file), size: info.size };
  }

  async delete(key: string): Promise<void> {
    await rm(this.fileFor(key), { force: true });
  }

  private fileFor(key: string): string {
    const parts = assertKey(key);
    if (parts.length !== 2) throw new AttachmentStorageError("附件存储键无效。");
    const root = path.resolve(this.dataDir, "attachments");
    const file = path.resolve(root, parts[0] ?? "", parts[1] ?? "");
    if (file !== root && !file.startsWith(root + path.sep)) throw new AttachmentStorageError("附件存储键无效。");
    return file;
  }
}

export class S3AttachmentStorage implements AttachmentStorage {
  readonly backend = "s3" as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(private readonly options: S3AttachmentOptions) {
    this.prefix = options.prefix;
    const config: S3ClientConfig = {
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    };
    if (options.endpoint) config.endpoint = options.endpoint;
    if (options.accessKeyId && options.secretAccessKey) {
      config.credentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey };
    }
    this.client = new S3Client(config);
  }

  objectKey(taskId: string, attId: string): string {
    assertSegment(taskId);
    assertSegment(attId);
    return this.prefix ? `${this.prefix}/${taskId}/${attId}` : `${taskId}/${attId}`;
  }

  async put(key: string, tempFilePath: string, size: number, mimeType: string): Promise<StoredObject> {
    assertKey(key);
    const saved = await measureFile(tempFilePath, size);
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.options.bucket,
        Key: key,
        Body: createReadStream(tempFilePath),
        ContentLength: saved.size,
        ContentType: mimeType,
      }));
    } catch {
      throw new AttachmentBackendError("无法保存附件。");
    }
    return saved;
  }

  async get(key: string): Promise<AttachmentBody | null> {
    assertKey(key);
    try {
      const out = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
      return { stream: bodyStream(out.Body), size: out.ContentLength };
    } catch (error) {
      if (missingObject(error)) return null;
      throw new AttachmentBackendError("无法读取附件。");
    }
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }));
    } catch (error) {
      if (!missingObject(error)) throw new AttachmentBackendError("无法删除附件。");
    }
  }
}

function readAttachmentConfig(env: NodeJS.ProcessEnv): { backend: "local" } | { backend: "s3"; s3: S3AttachmentOptions } {
  const raw = (env.FOLIO_ATTACHMENT_STORAGE ?? "local").trim() || "local";
  if (raw !== "local" && raw !== "s3") {
    throw new AttachmentStorageConfigError("FOLIO_ATTACHMENT_STORAGE 只能是 local 或 s3。");
  }
  if (raw === "local") return { backend: "local" };
  const bucket = env.FOLIO_S3_BUCKET?.trim() ?? "";
  const region = env.FOLIO_S3_REGION?.trim() ?? "";
  if (!bucket) throw new AttachmentStorageConfigError("S3 附件存储需要 FOLIO_S3_BUCKET。");
  if (!region) throw new AttachmentStorageConfigError("S3 附件存储需要 FOLIO_S3_REGION。");
  const accessKeyId = env.FOLIO_S3_ACCESS_KEY_ID ?? "";
  const secretAccessKey = env.FOLIO_S3_SECRET_ACCESS_KEY ?? "";
  if ((accessKeyId === "") !== (secretAccessKey === "")) {
    throw new AttachmentStorageConfigError("FOLIO_S3_ACCESS_KEY_ID 和 FOLIO_S3_SECRET_ACCESS_KEY 必须同时设置或同时省略。");
  }
  const prefix = (env.FOLIO_S3_PREFIX ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (prefix && prefix.split("/").some((part) => !SEGMENT.test(part))) {
    throw new AttachmentStorageConfigError("FOLIO_S3_PREFIX 无效。");
  }
  const force = (env.FOLIO_S3_FORCE_PATH_STYLE ?? "").trim();
  return {
    backend: "s3",
    s3: {
      bucket,
      region,
      endpoint: s3Endpoint(env.FOLIO_S3_ENDPOINT),
      forcePathStyle: force === "1" || force === "true",
      prefix,
      accessKeyId: accessKeyId || undefined,
      secretAccessKey: secretAccessKey || undefined,
    },
  };
}

function s3Endpoint(value: string | undefined): string | undefined {
  const endpoint = value?.trim() ?? "";
  if (!endpoint) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 不是合法的 URL。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 只能是 http 或 https。");
  }
  if (url.username || url.password) {
    throw new AttachmentStorageConfigError("FOLIO_S3_ENDPOINT 不能包含用户名或密码。");
  }
  return endpoint;
}

function assertSegment(value: string): void {
  if (!SEGMENT.test(value)) throw new AttachmentStorageError("附件存储键无效。");
}

function assertKey(key: string): string[] {
  const parts = key.split("/");
  if (parts.length < 2 || parts.some((part) => !SEGMENT.test(part))) {
    throw new AttachmentStorageError("附件存储键无效。");
  }
  return parts;
}

async function writeHashed(source: string, part: string, declaredSize: number): Promise<StoredObject> {
  const hash = createHash("sha256");
  let size = 0;
  const input = createReadStream(source);
  const output = createWriteStream(part);
  try {
    for await (const piece of input) {
      const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      size += buf.length;
      if (size > MAX_ATTACHMENT_BYTES) throw new AttachmentStorageError("附件不能超过 25MB。");
      hash.update(buf);
      if (!output.write(buf)) await once(output, "drain");
    }
    await endFile(output);
  } catch (error) {
    input.destroy();
    output.destroy();
    await rm(part, { force: true });
    throw error;
  }
  if (size !== declaredSize) {
    await rm(part, { force: true });
    throw new AttachmentStorageError("附件大小不一致。");
  }
  return { sha256: hash.digest("hex"), size };
}

async function measureFile(file: string, declaredSize: number): Promise<StoredObject> {
  const hash = createHash("sha256");
  let size = 0;
  const input = createReadStream(file);
  try {
    for await (const piece of input) {
      const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      size += buf.length;
      if (size > MAX_ATTACHMENT_BYTES) throw new AttachmentStorageError("附件不能超过 25MB。");
      hash.update(buf);
    }
  } catch (error) {
    input.destroy();
    throw error;
  }
  if (size !== declaredSize) throw new AttachmentStorageError("附件大小不一致。");
  return { sha256: hash.digest("hex"), size };
}

function endFile(file: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    file.once("error", onError);
    file.end(() => {
      file.off("error", onError);
      resolve();
    });
  });
}

function bodyStream(body: GetObjectCommandOutput["Body"]): Readable {
  if (!body) throw new AttachmentStorageError("无法读取附件。");
  if (body instanceof Readable) return body;
  return Readable.from(body as AsyncIterable<Uint8Array>);
}

function missingObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const named = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return named.$metadata?.httpStatusCode === 404 || named.name === "NotFound" || named.name === "NoSuchKey";
}

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const points = Array.from(filename).slice(0, 180);
  let ascii = "";
  let unicode = "";
  for (const char of points) {
    const cp = char.codePointAt(0) ?? 0;
    const lone = cp >= 0xd800 && cp <= 0xdfff;
    const stripped = cp < 32 || cp === 127 || cp === 0x22 || cp === 0x5c;
    if (!stripped) ascii += cp > 126 || lone ? "_" : char;
    unicode += lone ? "_" : char;
  }
  const fallback = ascii.trim() || "attachment";
  const star = encodeURIComponent(unicode).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const header = `${kind}; filename="${fallback}"; filename*=UTF-8''${star}`;
  for (let index = 0; index < header.length; index += 1) {
    if ((header.charCodeAt(index) ?? 0) > 255) {
      throw new AttachmentStorageError("附件响应头无效。");
    }
  }
  return header;
}

export type PendingAttachmentDelete = {
  id: string;
  storage_backend: string;
  storage_key: string;
};

type PendingDeleteStore = {
  listPendingAttachmentDeletes(backend: AttachmentStorage["backend"], limit: number): PendingAttachmentDelete[];
  countPendingAttachmentDeletes(backend: AttachmentStorage["backend"]): number;
  deletePendingAttachmentDelete(id: string): void;
  recordPendingAttachmentDeleteFailure(id: string, lastError: string): void;
};

const DRAIN_BATCH = 32;
const DRAIN_BACKOFF_START_MS = 200;
const DRAIN_BACKOFF_MAX_MS = 30_000;
const DEFAULT_DELETE_TIMEOUT_MS = 15_000;

type DrainGate = {
  storage: AttachmentStorage;
  store: PendingDeleteStore | null;
  current: Promise<void> | null;
  timer: NodeJS.Timeout | null;
  backoffMs: number;
  queued: boolean;
  stopped: boolean;
  deleteTimeoutMs: number;
};

const drainGates = new WeakMap<AttachmentStorage, DrainGate>();

function drainGate(storage: AttachmentStorage): DrainGate {
  let gate = drainGates.get(storage);
  if (!gate) {
    gate = {
      storage,
      store: null,
      current: null,
      timer: null,
      backoffMs: 0,
      queued: false,
      stopped: false,
      deleteTimeoutMs: DEFAULT_DELETE_TIMEOUT_MS,
    };
    drainGates.set(storage, gate);
  }
  return gate;
}

export function stopPendingAttachmentDeleteDrain(storage: AttachmentStorage): void {
  const gate = drainGates.get(storage);
  if (!gate) return;
  gate.stopped = true;
  gate.queued = false;
  if (gate.timer) {
    clearTimeout(gate.timer);
    gate.timer = null;
  }
}

function armDrain(gate: DrainGate): void {
  if (gate.stopped || !gate.queued || !gate.store || gate.current || gate.timer) return;
  gate.timer = setTimeout(() => {
    gate.timer = null;
    void startDrain(gate, false);
  }, gate.backoffMs);
  gate.timer.unref();
}

export function schedulePendingAttachmentDeleteDrain(store: PendingDeleteStore, storage: AttachmentStorage): void {
  const gate = drainGate(storage);
  if (gate.stopped) return;
  gate.store = store;
  gate.queued = true;
  if (gate.current) return;
  armDrain(gate);
}

export async function drainPendingAttachmentDeletes(
  store: PendingDeleteStore,
  storage: AttachmentStorage,
  options?: { deleteTimeoutMs?: number },
): Promise<void> {
  const gate = drainGate(storage);
  if (options?.deleteTimeoutMs !== undefined) gate.deleteTimeoutMs = options.deleteTimeoutMs;
  if (gate.stopped) return;
  gate.store = store;
  gate.queued = true;
  if (gate.timer) {
    clearTimeout(gate.timer);
    gate.timer = null;
  }
  if (gate.current) await gate.current;
  if (gate.stopped || !gate.queued) return;
  if (gate.timer) {
    clearTimeout(gate.timer);
    gate.timer = null;
  }
  await startDrain(gate, true);
}

function startDrain(gate: DrainGate, explicit: boolean): Promise<void> {
  if (gate.stopped || !gate.store || gate.current) return Promise.resolve();
  let resolveIdle: () => void = () => {};
  const idle = new Promise<void>((resolve) => {
    resolveIdle = resolve;
  });
  gate.current = idle;
  void executeDrain(gate, explicit)
    .catch(() => {
      // The batch records per-key failures; a closed desk must not reject waiters.
    })
    .finally(() => {
      const follow = gate.queued && !gate.stopped;
      const delay = gate.backoffMs;
      if (gate.current === idle) gate.current = null;
      resolveIdle();
      if (!follow || gate.current || gate.stopped) return;
      gate.timer = setTimeout(() => {
        gate.timer = null;
        void startDrain(gate, false);
      }, delay);
      gate.timer.unref();
    });
  return idle;
}

async function executeDrain(gate: DrainGate, explicit: boolean): Promise<void> {
  let batches = 0;
  while (!gate.stopped && gate.queued && gate.store) {
    gate.queued = false;
    const outcome = await runDrainBatch(gate.store, gate.storage);
    if (gate.stopped) return;
    if (outcome.failed > 0) {
      gate.backoffMs = gate.backoffMs === 0 ? DRAIN_BACKOFF_START_MS : Math.min(gate.backoffMs * 2, DRAIN_BACKOFF_MAX_MS);
      if (outcome.pending > 0) gate.queued = true;
      return;
    }
    gate.backoffMs = 0;
    if (outcome.pending > 0) gate.queued = true;
    batches += 1;
    if (!explicit && batches >= 1) return;
  }
}

async function runDrainBatch(
  store: PendingDeleteStore,
  storage: AttachmentStorage,
): Promise<{ failed: number; pending: number }> {
  const rows = store.listPendingAttachmentDeletes(storage.backend, DRAIN_BATCH);
  const timeoutMs = drainGate(storage).deleteTimeoutMs;
  let failed = 0;
  for (const row of rows) {
    if (row.storage_backend !== storage.backend) continue;
    try {
      await withDeleteTimeout(storage.delete(row.storage_key), timeoutMs);
      store.deletePendingAttachmentDelete(row.id);
    } catch (error) {
      failed += 1;
      try {
        store.recordPendingAttachmentDeleteFailure(row.id, error instanceof Error ? error.name : "error");
      } catch {
        // Desk already closed.
      }
    }
  }
  let pending: number;
  try {
    pending = store.countPendingAttachmentDeletes(storage.backend);
  } catch {
    pending = 0;
  }
  return { failed, pending };
}

function withDeleteTimeout(work: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("delete_timeout")), timeoutMs);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
