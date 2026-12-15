import { createHash } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Transform, Writable, type Readable as NodeReadable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import Busboy from "busboy";
import { renderError, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import { MAX_ATTACHMENT_BYTES } from "./attachments.js";

export const MAX_UPLOAD_BODY_BYTES = MAX_ATTACHMENT_BYTES + 256 * 1024;
export const MAX_UPLOAD_FIELDS = 8;
export const MAX_UPLOAD_PARTS = 16;
export const MAX_UPLOAD_FIELD_BYTES = 16 * 1024;

let streamingUploadTempRoot: string | null = null;

export function setStreamingUploadTempRoot(root: string | null): void {
  streamingUploadTempRoot = root;
}

export class MultipartReadError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: "bad_file" | "bad_multipart" | "too_large",
    readonly errorKey: ErrorKey,
    readonly errorParams?: ErrorParams,
  ) {
    super(renderError(errorKey, "zh", errorParams));
    this.name = "MultipartReadError";
  }
}

type ParsedUpload = {
  dir: string;
  filePath: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
};

class BodyTooLargeError extends Error {
  constructor() {
    super("BODY_TOO_LARGE");
    this.name = "BodyTooLargeError";
  }
}

export async function parseStreamingUpload(request: Request): Promise<ParsedUpload> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\b/i.test(contentType)) {
    throw new MultipartReadError(400, "bad_file", "multipart.file_field");
  }
  const web = request.body;
  if (!web) throw new MultipartReadError(400, "bad_file", "multipart.file_field");

  const override = streamingUploadTempRoot;
  const dir = override ?? (await mkdtemp(path.join(tmpdir(), "folio-upload-")));
  const filePath = path.join(dir, "body.part");
  try {
    const parsed = await readParts(web, contentType, filePath);
    return { dir, filePath, ...parsed };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function readParts(
  web: ReadableStream<Uint8Array>,
  contentType: string,
  filePath: string,
): Promise<{ filename: string; mime: string; size: number; sha256: string }> {
  let resolve: (value: { filename: string; mime: string; size: number; sha256: string }) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<{ filename: string; mime: string; size: number; sha256: string }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let total = 0;
  let fileBytes = 0;
  let settled = false;
  let failed = false;
  let aborted = false;
  let endRequested = false;
  let outputError: Error | null = null;
  let output: WriteStream | null = null;
  let sawFile = false;
  let filename = "";
  let mime = "";
  let activeFile: NodeReadable | null = null;
  const hash = createHash("sha256");
  const source = Readable.fromWeb(web as unknown as WebReadableStream);

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_UPLOAD_BODY_BYTES) {
        callback(new BodyTooLargeError());
        return;
      }
      callback(null, buf);
    },
  });

  let parser: Writable;
  try {
    parser = Busboy({
      headers: { "content-type": contentType },
      defParamCharset: "utf8",
      limits: {
        files: 1,
        fields: MAX_UPLOAD_FIELDS,
        // busboy marks a field truncated once fieldSize === limit, and emits
        // partsLimit on the closing boundary of the Nth part. One past the
        // declared max keeps an exact-limit body legal.
        parts: MAX_UPLOAD_PARTS + 1,
        fieldSize: MAX_UPLOAD_FIELD_BYTES + 1,
        fileSize: MAX_ATTACHMENT_BYTES + 1,
      },
    });
  } catch {
    reject(new MultipartReadError(400, "bad_multipart", "multipart.malformed"));
    return promise;
  }

  const fail = (error: Error) => {
    if (settled) return;
    failed = true;
    aborted = true;
    settled = true;
    activeFile?.resume();
    queueMicrotask(() => {
      destroyQuiet(source);
      destroyQuiet(limiter);
      destroyQuiet(parser);
      if (output && !output.closed) {
        output.once("close", () => reject(error));
        destroyQuiet(output);
        return;
      }
      reject(error);
    });
  };

  const maybeResolve = () => {
    if (!endRequested || outputError || failed || aborted || settled) return;
    settled = true;
    resolve({ filename, mime, size: fileBytes, sha256: hash.digest("hex") });
  };

  limiter.on("error", (error: Error) => {
    if (error instanceof BodyTooLargeError) {
      fail(new MultipartReadError(413, "too_large", "attachment.too_large"));
      return;
    }
    fail(new MultipartReadError(400, "bad_file", "multipart.interrupted"));
  });
  source.on("error", () => fail(new MultipartReadError(400, "bad_file", "multipart.interrupted")));
  parser.on("error", () => fail(new MultipartReadError(400, "bad_multipart", "multipart.malformed")));
  parser.on("partsLimit", () => fail(new MultipartReadError(400, "bad_multipart", "multipart.too_many_parts")));
  parser.on("filesLimit", () => fail(new MultipartReadError(400, "bad_multipart", "multipart.single_file")));
  parser.on("fieldsLimit", () => fail(new MultipartReadError(400, "bad_multipart", "multipart.too_many_fields")));
  parser.on("field", (_name, value, info) => {
    if (info.valueTruncated || Buffer.byteLength(value) > MAX_UPLOAD_FIELD_BYTES) {
      fail(new MultipartReadError(400, "bad_multipart", "multipart.field_too_long"));
    }
  });
  parser.on("file", (name, stream, info) => {
    stream.on("error", () => fail(new MultipartReadError(400, "bad_file", "multipart.interrupted")));
    activeFile = stream;
    if (settled) {
      stream.resume();
      return;
    }
    if (name !== "file" || sawFile) {
      stream.resume();
      fail(new MultipartReadError(400, "bad_file", "multipart.file_field"));
      return;
    }
    sawFile = true;
    filename = info.filename ?? "";
    mime = info.mimeType || "application/octet-stream";
    output = createWriteStream(filePath);
    output.on("error", (error: Error) => {
      outputError = error;
      if (settled) return;
      failed = true;
      aborted = true;
      settled = true;
      activeFile?.resume();
      destroyQuiet(source);
      destroyQuiet(limiter);
      destroyQuiet(parser);
      if (output && !output.destroyed) destroyQuiet(output);
      reject(new Error("附件没有写完。"));
    });
    output.on("finish", maybeResolve);
    output.on("close", maybeResolve);
    stream.on("limit", () => fail(new MultipartReadError(413, "too_large", "attachment.too_large")));
    stream.on("data", (chunk: Buffer | string) => {
      if (settled || !output) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      fileBytes += buf.length;
      if (fileBytes > MAX_ATTACHMENT_BYTES) {
        fail(new MultipartReadError(413, "too_large", "attachment.too_large"));
        return;
      }
      hash.update(buf);
      if (!output.write(buf)) stream.pause();
    });
    output.on("drain", () => {
      if (!settled) stream.resume();
    });
  });
  parser.on("close", () => {
    if (settled || failed) return;
    if (!sawFile || !output) {
      fail(new MultipartReadError(400, "bad_file", "multipart.file_field"));
      return;
    }
    if (outputError || aborted) return;
    endRequested = true;
    output.end();
  });

  source.pipe(limiter).pipe(parser);
  return promise;
}

function destroyQuiet(stream: { destroy: () => unknown }): void {
  try {
    stream.destroy();
  } catch {
    // The original upload error is the one the caller sees.
  }
}
