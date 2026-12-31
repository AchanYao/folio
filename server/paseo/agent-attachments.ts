import { readFile, rm } from "node:fs/promises";
import type { UploadedAttachmentReceiptDto } from "@shared/dto/workspace-controls.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { MultipartReadError, parseStreamingUpload } from "../storage/multipart.js";
import type { DaemonControlAccess, DaemonUploadedFile } from "./daemon-registry.js";

const MAX_CONCURRENT_UPLOADS = 2;
const MAX_RECEIPTS = 256;
const RECEIPT_TTL_MS = 30 * 60 * 1000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;

type StoredReceipt = {
  uploadId: string;
  connectionId: string;
  endpointGeneration: number;
  file: DaemonUploadedFile;
  expiresAt: number;
};

const receipts = new Map<string, StoredReceipt>();
let activeUploads = 0;

function pruneExpired(now = Date.now()): void {
  for (const [id, entry] of receipts) {
    if (entry.expiresAt <= now) receipts.delete(id);
  }
}

function storeReceipt(entry: StoredReceipt): void {
  pruneExpired();
  while (receipts.size >= MAX_RECEIPTS) {
    const oldest = receipts.keys().next().value;
    if (oldest === undefined) break;
    receipts.delete(oldest);
  }
  receipts.set(entry.uploadId, entry);
}

/**
 * A4 / INV-4: Stream multipart upload via busboy (25 MiB cap), enforce process-wide
 * concurrency limit of 2 (429 upload_busy), upload to Paseo Daemon (no inline fallback),
 * store server-side receipt scoped to (connectionId, endpointGeneration), and NEVER
 * return daemon filesystem `path` to the browser.
 */
export async function uploadAgentAttachment(input: {
  request: Request;
  connectionId: string;
  endpointGeneration: number;
  access: DaemonControlAccess;
  isValid: () => boolean;
}): Promise<UploadedAttachmentReceiptDto> {
  if (!input.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
  const features = input.access.getServerInfoFeatures();
  if (!features.uploadedImageAttachments) {
    throw httpError(409, "upload_unsupported", "agent_control.upload_unsupported");
  }
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    throw httpError(429, "upload_busy", "agent_control.upload_busy");
  }
  activeUploads += 1;
  let tempDir: string | null = null;
  try {
    let parsed;
    try {
      parsed = await parseStreamingUpload(input.request);
    } catch (error) {
      if (error instanceof MultipartReadError) {
        throw httpError(error.status, error.code, error.errorKey, error.errorParams);
      }
      throw httpError(400, "bad_file", "multipart.file_field");
    }
    tempDir = parsed.dir;
    if (parsed.size <= 0) {
      throw httpError(400, "bad_file", "multipart.file_field");
    }
    if (!input.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
    const buffer = await readFile(parsed.filePath);
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let uploaded;
    try {
      uploaded = await input.access.uploadFile({
        fileName: parsed.filename || "attachment",
        mimeType: parsed.mime || "application/octet-stream",
        bytes,
      });
    } catch {
      throw httpError(502, "upload_failed", "agent_control.upload_failed");
    }
    if (!input.isValid()) throw httpError(409, "not_live", "workspace.host_offline");
    if (!uploaded?.file || uploaded.error) {
      throw httpError(502, "upload_failed", "agent_control.upload_failed");
    }
    const uploadId = newId("upl");
    const isImage = uploaded.file.role === "image" || uploaded.file.mimeType.toLowerCase().startsWith("image/");
    const normalizedFile: DaemonUploadedFile = isImage
      ? { ...uploaded.file, role: "image" }
      : uploaded.file;
    storeReceipt({
      uploadId,
      connectionId: input.connectionId,
      endpointGeneration: input.endpointGeneration,
      file: normalizedFile,
      expiresAt: Date.now() + RECEIPT_TTL_MS,
    });
    return {
      uploadId,
      fileName: normalizedFile.fileName,
      mimeType: normalizedFile.mimeType,
      size: normalizedFile.size,
      ...(normalizedFile.role ? { role: normalizedFile.role } : {}),
    };
  } finally {
    activeUploads = Math.max(0, activeUploads - 1);
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function resolveUploadReceipts(
  connectionId: string,
  endpointGeneration: number,
  uploadIds: readonly string[],
): DaemonUploadedFile[] {
  if (uploadIds.length === 0) return [];
  if (uploadIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw httpError(400, "bad_field", "agent_control.upload_too_many");
  }
  const now = Date.now();
  pruneExpired(now);
  const resolved: DaemonUploadedFile[] = [];
  const seen = new Set<string>();
  for (const rawId of uploadIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const entry = receipts.get(id);
    if (
      !entry
      || entry.expiresAt <= now
      || entry.connectionId !== connectionId
      || entry.endpointGeneration !== endpointGeneration
    ) {
      throw httpError(400, "upload_receipt_invalid", "agent_control.upload_receipt_invalid");
    }
    resolved.push(entry.file);
  }
  return resolved;
}

/** Test-only reset helper. */
export function clearUploadReceiptsForTest(): void {
  receipts.clear();
  activeUploads = 0;
}
